import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { WatchHeader } from "../web/src/convo";
import { shouldGuardLeave } from "../web/src/screens/Play";
import { Topbar, handleWordmarkClick } from "../web/src/ui";

function clickEvent(overrides: Partial<{
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}> = {}) {
  const preventDefault = vi.fn();
  return {
    event: {
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault,
      ...overrides,
    },
    preventDefault,
  };
}

describe("shouldGuardLeave", () => {
  it("guards only playable live human games with at least one turn asked", () => {
    expect(shouldGuardLeave({ canPlay: true, isHuman: true, turnsCount: 1 })).toBe(true);
    expect(shouldGuardLeave({ canPlay: true, isHuman: true, turnsCount: 19 })).toBe(true);
  });

  it("does not guard 0-turn human games, finished/unplayable games, or AI games", () => {
    expect(shouldGuardLeave({ canPlay: true, isHuman: true, turnsCount: 0 })).toBe(false);
    expect(shouldGuardLeave({ canPlay: false, isHuman: true, turnsCount: 5 })).toBe(false);
    expect(shouldGuardLeave({ canPlay: false, isHuman: false, turnsCount: 5 })).toBe(false);
    expect(shouldGuardLeave({ canPlay: true, isHuman: false, turnsCount: 5 })).toBe(false);
  });
});

describe("handleWordmarkClick", () => {
  it("prompts instead of navigating on a plain click when guarded", () => {
    const { event, preventDefault } = clickEvent();
    const onPrompt = vi.fn();
    const onNavigate = vi.fn();

    expect(handleWordmarkClick(event, { guarded: true, onPrompt, onNavigate })).toBe("prompt");
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onPrompt).toHaveBeenCalledTimes(1);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("navigates straight to / on a plain click when unguarded", () => {
    const { event, preventDefault } = clickEvent();
    const onPrompt = vi.fn();
    const onNavigate = vi.fn();

    expect(handleWordmarkClick(event, { guarded: false, onPrompt, onNavigate })).toBe("navigate");
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith("/");
    expect(onPrompt).not.toHaveBeenCalled();
  });

  it("lets modifier, middle, and already-prevented clicks keep browser defaults", () => {
    const cases = [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
      { defaultPrevented: true },
    ];
    for (const guarded of [true, false]) {
      for (const overrides of cases) {
        const { event, preventDefault } = clickEvent(overrides);
        const onPrompt = vi.fn();
        const onNavigate = vi.fn();

        expect(handleWordmarkClick(event, { guarded, onPrompt, onNavigate })).toBe("ignore");
        expect(preventDefault).not.toHaveBeenCalled();
        expect(onPrompt).not.toHaveBeenCalled();
        expect(onNavigate).not.toHaveBeenCalled();
      }
    }
  });
});

describe("Topbar", () => {
  it("renders a plain wordmark link without confirmation markup when unguarded", () => {
    const html = renderToStaticMarkup(createElement(Topbar, { guarded: false, route: "/game/g1" }));
    expect(html).toContain('class="wordmark"');
    expect(html).toContain('href="/"');
    expect(html).not.toContain("aria-expanded");
    expect(html).not.toContain("leave-confirm");
  });

  it("renders the inline confirmation styled like Give up when confirming on a guarded route", () => {
    const idle = renderToStaticMarkup(createElement(Topbar, { guarded: true, route: "/game/g1" }));
    expect(idle).toContain('aria-expanded="false"');
    expect(idle).not.toContain("leave-confirm");

    const open = renderToStaticMarkup(createElement(Topbar, { guarded: true, route: "/game/g1", initialConfirming: true }));
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain('class="leave-confirm rise"');
    expect(open).toContain("Leave game?");
    expect(open).toContain('>Cancel</button>');
    expect(open).toContain('class="btn small danger">Leave</button>');
  });

  it("never guards or shows confirmation once on /", () => {
    const home = renderToStaticMarkup(createElement(Topbar, { guarded: true, route: "/", initialConfirming: true }));
    expect(home).not.toContain("aria-expanded");
    expect(home).not.toContain("leave-confirm");
  });

  it("wires LeaveGuardContext in main.tsx, limits Topbar to utility routes, and defines mobile tap-target rules after base CSS", () => {
    const main = readFileSync(new URL("../web/src/main.tsx", import.meta.url), "utf8");
    expect(main).toContain("LeaveGuardContext.Provider");
    expect(main).toContain("LeaveGuardStateContext.Provider");
    expect(main).toContain("{isUtility && <Topbar guarded={guarded} route={route} />}");

    const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
    const baseIdx = css.indexOf(".leave-confirm {");
    const mediaIdx = css.indexOf(".leave-confirm .btn.small {\n    font-size: 14px;\n    min-height: 44px;");
    expect(baseIdx).toBeGreaterThan(-1);
    expect(mediaIdx).toBeGreaterThan(baseIdx);
    expect(css).toContain(".leave-confirm .btn.small:not(.danger)");
  });
});

describe("WatchHeader guarded home icon", () => {
  const baseProps = {
    guesser: { label: "You" },
    answerer: { label: "AI" },
    turns: [],
    result: null,
    secret: null,
  };

  it("renders a plain home icon link without confirmation markup when unguarded", () => {
    const html = renderToStaticMarkup(createElement(WatchHeader, { ...baseProps, guarded: false }));
    expect(html).toContain('class="home-btn "');
    expect(html).toContain('href="/"');
    expect(html).toContain('aria-label="Home"');
    expect(html).not.toContain("aria-expanded");
    expect(html).not.toContain("leave-confirm");
  });

  it("renders inline confirmation inside the game header when guarded and confirming", () => {
    const idle = renderToStaticMarkup(createElement(WatchHeader, { ...baseProps, guarded: true }));
    expect(idle).toContain('aria-expanded="false"');
    expect(idle).not.toContain("leave-confirm");

    const open = renderToStaticMarkup(createElement(WatchHeader, { ...baseProps, guarded: true, initialConfirming: true }));
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain('class="leave-confirm rise"');
    expect(open).toContain("Leave game?");
    expect(open).toContain(">Cancel</button>");
    expect(open).toContain('class="btn small danger">Leave</button>');
  });
});
