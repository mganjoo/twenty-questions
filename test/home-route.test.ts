import { describe, expect, it } from "vitest";
import { AUTO_ANSWERER, AUTO_MODEL, FREE_PAIR, MODELS } from "../src/engine/models";
import { HUMAN_DEFAULT_PAIR, homeUrl, pairHome, parseHome } from "../web/src/lib/homeRoute";

const paid = { guesser: MODELS.find((m) => m.id !== FREE_PAIR.guesser)!.id, answerer: MODELS.find((m) => m.id !== FREE_PAIR.answerer)!.id };

describe("Home in the URL", () => {
  it("is bare / when nothing is picked", () => {
    expect(homeUrl({ mode: "ai", category: null, q: "", pair: FREE_PAIR, title: null })).toBe("/");
    expect(parseHome("/")).toEqual({ mode: "ai", category: null, q: "", pair: FREE_PAIR, title: null });
  });
  it("round-trips category, search, models and chosen article", () => {
    const s = { mode: "ai" as const, category: "place" as const, q: "eiff", pair: paid, title: "Eiffel Tower" };
    const h = homeUrl(s);
    expect(h).toMatch(/^\/\?c=place&q=eiff&g=.+&a=.+&t=Eiffel\+Tower$/);
    expect(parseHome(h)).toEqual(s);
  });
  it("keeps odd characters in the search", () => {
    const s = { mode: "ai" as const, category: "food" as const, q: "mac & cheese #1?", pair: FREE_PAIR, title: null };
    expect(parseHome(homeUrl(s))).toEqual(s);
  });
  it("leaves out the free pair", () => {
    expect(homeUrl({ mode: "ai", category: "animal", q: "", pair: FREE_PAIR, title: null })).toBe("/?c=animal");
  });
  it("never serializes auto into an AI mode URL", () => {
    expect(homeUrl({ mode: "ai", category: "animal", q: "", pair: HUMAN_DEFAULT_PAIR, title: null })).toBe("/?c=animal");
  });
  it("drops invalid values", () => {
    expect(parseHome("/?c=vehicle&q=car&t=Car")).toEqual({ mode: "ai", category: null, q: "", pair: FREE_PAIR, title: null });
    expect(parseHome("/?c=place&q=&t=")).toEqual({ mode: "ai", category: "place", q: "", pair: FREE_PAIR, title: null });
    expect(parseHome(`/?c=place&g=nope&a=${paid.answerer}`).pair).toEqual(FREE_PAIR);
    expect(parseHome("/?m=other").mode).toBe("ai");
  });
  it("falls back to the given pair when the URL has none", () => {
    expect(parseHome("/?c=place", paid).pair).toEqual(paid);
    expect(parseHome(homeUrl({ mode: "ai", category: "place", q: "", pair: paid, title: null }), FREE_PAIR).pair).toEqual(paid);
  });
  it("defaults You vs AI mode to Auto and omits a= for Auto", () => {
    expect(homeUrl({ mode: "human", category: null, q: "", pair: HUMAN_DEFAULT_PAIR, title: null })).toBe("/?m=you");
    expect(homeUrl({ mode: "human", category: "place", q: "", pair: HUMAN_DEFAULT_PAIR, title: null })).toBe("/?m=you&c=place");
    expect(parseHome("/?m=you")).toEqual({ mode: "human", category: null, q: "", pair: HUMAN_DEFAULT_PAIR, title: null });
    expect(parseHome("/?m=you&c=place")).toEqual({ mode: "human", category: "place", q: "", pair: HUMAN_DEFAULT_PAIR, title: null });
    expect(parseHome("/?m=you&c=place&a=auto")).toEqual({ mode: "human", category: "place", q: "", pair: HUMAN_DEFAULT_PAIR, title: null });
    expect(parseHome("/?m=you&c=place&a=gone/model")).toEqual({ mode: "human", category: "place", q: "", pair: HUMAN_DEFAULT_PAIR, title: null });
  });
  it("round-trips explicit concrete models (including Hydrogen) in You vs AI mode", () => {
    for (const answerer of [paid.answerer, FREE_PAIR.answerer]) {
      const withCat = { mode: "human" as const, category: "place" as const, q: "", pair: { guesser: FREE_PAIR.guesser, answerer }, title: null };
      const u = homeUrl(withCat);
      expect(u).toMatch(/^\/\?m=you&c=place&a=.+$/);
      expect(u).not.toContain("g=");
      expect(parseHome(u)).toEqual(withCat);
    }
  });
  it("drops search query and title in You vs AI mode", () => {
    expect(parseHome("/?m=you&c=place&q=paris&t=Paris")).toEqual({ mode: "human", category: "place", q: "", pair: HUMAN_DEFAULT_PAIR, title: null });
  });
});

describe("Again after a game", () => {
  it("keeps a paid pair in the link, and is plain Home for the free pair, auto, or unknown models", () => {
    expect(parseHome(pairHome(paid.guesser, paid.answerer))).toEqual({ mode: "ai", category: null, q: "", pair: paid, title: null });
    expect(pairHome(FREE_PAIR.guesser, FREE_PAIR.answerer)).toBe("/");
    expect(pairHome(AUTO_MODEL, AUTO_MODEL)).toBe("/");
    expect(pairHome(AUTO_MODEL, paid.answerer)).toBe("/");
    expect(pairHome("gone/model", paid.answerer)).toBe("/");
  });
  it("returns to You vs AI with Auto for Auto/unknown games and keeps concrete models", () => {
    expect(pairHome("human", AUTO_ANSWERER)).toBe("/?m=you");
    expect(parseHome(pairHome("human", AUTO_ANSWERER))).toEqual({
      mode: "human",
      category: null,
      q: "",
      pair: HUMAN_DEFAULT_PAIR,
      title: null,
    });
    expect(parseHome(pairHome("human", paid.answerer))).toEqual({
      mode: "human",
      category: null,
      q: "",
      pair: { guesser: FREE_PAIR.guesser, answerer: paid.answerer },
      title: null,
    });
    expect(parseHome(pairHome("human", FREE_PAIR.answerer))).toEqual({
      mode: "human",
      category: null,
      q: "",
      pair: { guesser: FREE_PAIR.guesser, answerer: FREE_PAIR.answerer },
      title: null,
    });
    expect(pairHome("human", "gone/model")).toBe("/?m=you");
  });
});
