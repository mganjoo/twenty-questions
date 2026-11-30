import { describe, expect, it } from "vitest";
import { forgetHome, saveDebugReturn, saveHome, savedHome, takeDebugReturn } from "../web/src/lib/signInReturn";

function memory() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    raw: m,
  };
}

const eiffel = { title: "Eiffel Tower", thumbnail: "https://x/e.jpg", category: "place" as const };

describe("Home return", () => {
  it("restores category, search and chosen article", () => {
    const s = memory();
    saveHome({ category: "place", q: "eiff", secret: eiffel }, s);
    expect(savedHome(s)).toEqual({ category: "place", q: "eiff", secret: eiffel });
  });
  it("survives repeated reads until forgotten, then is gone", () => {
    const s = memory();
    saveHome({ category: "food", q: "", secret: null }, s);
    expect(savedHome(s)).toEqual(savedHome(s));
    forgetHome(s);
    expect(savedHome(s)).toBeNull();
  });
  it("ignores bad state", () => {
    const s = memory();
    s.setItem("home-picks", "{nope");
    expect(savedHome(s)).toBeNull();
    s.setItem("home-picks", JSON.stringify({ category: "vehicle", q: "car", secret: null }));
    expect(savedHome(s)).toBeNull();
    s.setItem("home-picks", JSON.stringify({ category: "place", q: 3 }));
    expect(savedHome(s)).toBeNull();
    s.setItem("home-picks", JSON.stringify({ category: "place", q: "x", secret: { title: 1, category: "place" } }));
    expect(savedHome(s)).toEqual({ category: "place", q: "x", secret: null });
  });
  it("copes with blocked storage", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => saveHome({ category: "place", q: "", secret: null }, blocked)).not.toThrow();
    expect(savedHome(blocked)).toBeNull();
    expect(takeDebugReturn(blocked)).toBeNull();
    expect(savedHome(null)).toBeNull();
  });
});

describe("Home and debug returns don't clash", () => {
  it("a debug sign-in drops saved Home picks", () => {
    const s = memory();
    saveHome({ category: "place", q: "eiff", secret: null }, s);
    saveDebugReturn("#/debug", s);
    expect(savedHome(s)).toBeNull();
    expect(takeDebugReturn(s)).toBe("#/debug");
    expect(takeDebugReturn(s)).toBeNull();
  });
  it("a Home sign-in drops a pending debug return", () => {
    const s = memory();
    saveDebugReturn("#/debug", s);
    saveHome({ category: "place", q: "eiff", secret: null }, s);
    expect(takeDebugReturn(s)).toBeNull();
    expect(savedHome(s)?.q).toBe("eiff");
  });
});
