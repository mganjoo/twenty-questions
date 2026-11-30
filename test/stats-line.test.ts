import { describe, expect, it } from "vitest";
import { statsLine } from "../web/src/lib/clients";

const text = (s: Parameters<typeof statsLine>[0]) => statsLine(s)?.map((p) => p.text + (p.href ? " ↗" : "")).join(" · ") ?? null;

describe("statsLine", () => {
  it("says once, not 1 time, and leaves out zero stumps", () => {
    expect(text({ played: 12, stumped: 3 })).toBe("Played 12 times · stumped 3");
    expect(text({ played: 1, stumped: 1 })).toBe("Played once · stumped once");
    expect(text({ played: 4, stumped: 0 })).toBe("Played 4 times");
    expect(text({ played: 1, stumped: 0 })).toBe("Played once");
  });

  it("links the last game, and the last stump when it wasn't the last game", () => {
    expect(statsLine({ played: 3, stumped: 1, lastId: "b", lastStumpedId: "a" })).toEqual([
      { text: "Played 3 times" },
      { text: "stumped once", href: "/game/a" },
      { text: "last game", href: "/game/b" },
    ]);
    expect(statsLine({ played: 3, stumped: 2, lastId: "a", lastStumpedId: "a" })).toEqual([
      { text: "Played 3 times" },
      { text: "stumped 2", href: undefined },
      { text: "last game", href: "/game/a" },
    ]);
    expect(text({ played: 2, stumped: 0, lastId: "a", lastStumpedId: null })).toBe("Played 2 times · last game ↗");
  });

  it("shows nothing for a thing never played, or when stats failed", () => {
    expect(statsLine({ played: 0, stumped: 0, lastId: null, lastStumpedId: null })).toBeNull();
    expect(statsLine(null)).toBeNull();
  });
});
