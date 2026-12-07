import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GameResult } from "../src/engine/types";
import { Home } from "../web/src/screens/Home";
import {
  ACTIVE_HUMAN_GAME_KEY,
  ContinueGame,
  activeGameCheck,
  clearActiveHumanGame,
  readActiveHumanGame,
  saveActiveHumanGame,
} from "../web/src/screens/Play";
import { categoryColor } from "../web/src/ui";

function memory() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

describe("active human game storage", () => {
  it("saves, reads and clears the game", () => {
    const s = memory();
    expect(readActiveHumanGame(s)).toBeNull();
    saveActiveHumanGame({ id: "g1", category: "place" }, s);
    expect(JSON.parse(s.map.get(ACTIVE_HUMAN_GAME_KEY)!)).toEqual({ id: "g1", category: "place" });
    expect(readActiveHumanGame(s)).toEqual({ id: "g1", category: "place" });
    clearActiveHumanGame("g1", s);
    expect(s.map.has(ACTIVE_HUMAN_GAME_KEY)).toBe(false);
  });

  it("a newer game replaces the old one, and clearing the old one leaves it", () => {
    const s = memory();
    saveActiveHumanGame({ id: "old", category: "food" }, s);
    saveActiveHumanGame({ id: "new", category: "animal" }, s);
    clearActiveHumanGame("old", s);
    expect(readActiveHumanGame(s)).toEqual({ id: "new", category: "animal" });
  });

  it("ignores garbage and storage that is missing or throws", () => {
    const s = memory();
    for (const v of ["not json", "null", "{}", '{"id":"","category":"food"}', '{"id":3}']) {
      s.map.set(ACTIVE_HUMAN_GAME_KEY, v);
      expect(readActiveHumanGame(s)).toBeNull();
    }
    const broken = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    for (const st of [broken, null, undefined]) {
      expect(readActiveHumanGame(st)).toBeNull();
      expect(() => saveActiveHumanGame({ id: "g", category: "food" }, st)).not.toThrow();
      expect(() => clearActiveHumanGame("g", st)).not.toThrow();
    }
  });
});

describe("activeGameCheck", () => {
  it("shows only a live human game this browser can play", () => {
    expect(activeGameCheck({ status: "live", mode: "human", canPlay: true })).toBe("show");
  });

  it("clears finished, missing, unplayable or non-human games", () => {
    expect(activeGameCheck(null)).toBe("clear");
    expect(activeGameCheck({ status: "finished", result: {} as GameResult })).toBe("clear");
    expect(activeGameCheck({ status: "live", mode: "human", canPlay: false })).toBe("clear");
    expect(activeGameCheck({ status: "live", mode: "human" })).toBe("clear");
    expect(activeGameCheck({ status: "live", mode: "ai" })).toBe("clear");
  });

  it("keeps the entry when the check itself fails", () => {
    expect(activeGameCheck({ message: "Couldn't load the game. Try again." })).toBe("keep");
  });
});

describe("continue link", () => {
  it("links back to the game in the category's color", () => {
    const html = renderToStaticMarkup(createElement(ContinueGame, { game: { id: "abc", category: "place" } }));
    expect(html).toContain('href="/game/abc"');
    expect(html).toContain("Continue your place game →");
    expect(html).toContain(`color:${categoryColor("place")}`);
  });

  it("Home shows it above the logo, and nothing without one", () => {
    const props = { picked: null, onPick: () => {}, searching: false, children: null };
    const withLink = renderToStaticMarkup(
      createElement(Home, { ...props, resume: createElement(ContinueGame, { game: { id: "abc", category: "food" } }) }),
    );
    expect(withLink.indexOf("continue-game")).toBeGreaterThan(-1);
    expect(withLink.indexOf("continue-game")).toBeLessThan(withLink.indexOf('class="logo"'));
    expect(renderToStaticMarkup(createElement(Home, props))).not.toContain("continue-game");
  });
});
