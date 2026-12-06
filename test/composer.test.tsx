import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Turn } from "../web/src/convo";
import { COMPOSER_PLACEHOLDER_DESKTOP, Composer, restoreFailedDraft, sendComposerDraft } from "../web/src/screens/Play";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("Composer", () => {
  it("gives the input an id, name and label", () => {
    const html = renderToStaticMarkup(createElement(Composer, { sending: false, error: null, onSend: async () => true }));
    const input = html.match(/<input\b[^>]*>/)?.[0] ?? "";
    expect(input).toContain('id="human-turn-input"');
    expect(input).toContain('name="question"');
    expect(input).toContain('aria-label="Ask a yes/no question or make a guess"');
  });

  it("keeps the input enabled with the exact same placeholder while sending, and disables only the send button", () => {
    const idleHtml = renderToStaticMarkup(
      createElement(Composer, { sending: false, error: null, onSend: async () => true }),
    );
    const sendingHtml = renderToStaticMarkup(
      createElement(Composer, { sending: true, error: null, onSend: async () => true }),
    );

    const idleInput = idleHtml.match(/<input\b[^>]*>/)?.[0] ?? "";
    const sendingInput = sendingHtml.match(/<input\b[^>]*>/)?.[0] ?? "";
    const sendingButton = sendingHtml.match(/<button\b[^>]*type="submit"[^>]*>/)?.[0] ?? "";

    expect(idleInput).toContain(`placeholder="${COMPOSER_PLACEHOLDER_DESKTOP}"`);
    expect(sendingInput).toBe(idleInput);
    expect(sendingInput).not.toContain("disabled");
    expect(sendingHtml).not.toContain("composer busy");
    expect(sendingButton).toContain("disabled");
  });

  it("clears the input immediately on send before onSend resolves, and keeps any new text typed while waiting", async () => {
    let text = "  Is it alive?  ";
    const setText = (next: string | ((cur: string) => string)) => {
      text = typeof next === "function" ? next(text) : next;
    };
    const gate = deferred<boolean>();
    const onClear = vi.fn();
    const onSend = vi.fn(() => gate.promise);

    const pending = sendComposerDraft({ text, sending: false, setText, onSend, onClear });

    // Immediately cleared before onSend resolves.
    expect(text).toBe("");
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("Is it alive?");

    // User starts typing their next question while the AI is still answering.
    text = "Does it live in water?";
    gate.resolve(true);
    await expect(pending).resolves.toBe(true);
    expect(text).toBe("Does it live in water?");
  });

  it("blocks submission while sending without clearing what the user typed", async () => {
    let text = "Next question?";
    const setText = vi.fn((next: string | ((cur: string) => string)) => {
      text = typeof next === "function" ? next(text) : next;
    });
    const onSend = vi.fn(async () => true);

    await expect(sendComposerDraft({ text, sending: true, setText, onSend })).resolves.toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    expect(setText).not.toHaveBeenCalled();
    expect(text).toBe("Next question?");
  });

  it("restores the failed question when onSend fails and the user has not started typing anything else", async () => {
    let text = "Is it in Europe?";
    const setText = (next: string | ((cur: string) => string)) => {
      text = typeof next === "function" ? next(text) : next;
    };
    const gate = deferred<boolean>();
    const pending = sendComposerDraft({ text, sending: false, setText, onSend: () => gate.promise });

    expect(text).toBe("");
    gate.resolve(false);
    await expect(pending).resolves.toBe(false);
    expect(text).toBe("Is it in Europe?");
  });

  it("does not clobber a new draft when an earlier in-flight send fails", async () => {
    let text = "Is it in Europe?";
    const setText = (next: string | ((cur: string) => string)) => {
      text = typeof next === "function" ? next(text) : next;
    };
    const gate = deferred<boolean>();
    const pending = sendComposerDraft({ text, sending: false, setText, onSend: () => gate.promise });

    expect(text).toBe("");
    text = "Is it in Asia?";
    gate.resolve(false);
    await expect(pending).resolves.toBe(false);
    expect(text).toBe("Is it in Asia?");

    // Pure helper edge cases: whitespace-only still restores, non-empty preserves.
    expect(restoreFailedDraft("   ", "Original?")).toBe("Original?");
    expect(restoreFailedDraft("New draft", "Original?")).toBe("New draft");
  });
});

describe("Turn send animation", () => {
  it("uses send-lift for optimistic human turns and rise for AI/completed turns, respecting prefers-reduced-motion", () => {
    const sentHtml = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 1, kind: "question", text: "Is it alive?", answer: null, pending: "answer" },
      }),
    );
    const aiThinkingHtml = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 1, kind: "question", text: null, answer: null, pending: "question" },
      }),
    );
    const doneHtml = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 1, kind: "question", text: "Is it alive?", answer: "yes" },
      }),
    );

    expect(sentHtml).toContain("turn send-lift");
    expect(aiThinkingHtml).toContain("turn rise");
    expect(doneHtml).toContain("turn rise");

    const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
    expect(css).not.toContain(".composer.busy");
    expect(css).not.toContain(".watch-footer.with-controls");
    expect(css).toContain(".play-secondary");
    expect(css).toMatch(/\.composer-input\s*\{[^}]*font-size:\s*16px/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.send-lift \.q-bubble/);
  });
});
