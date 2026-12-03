import { describe, expect, it } from "vitest";
import { FREE_PAIR, MODELS } from "../src/engine/models";
import { homeUrl, pairHome, parseHome } from "../web/src/lib/homeRoute";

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
  it("round-trips You vs AI mode with category and answerer", () => {
    expect(homeUrl({ mode: "human", category: null, q: "", pair: FREE_PAIR, title: null })).toBe("/?m=you");
    expect(parseHome("/?m=you")).toEqual({ mode: "human", category: null, q: "", pair: FREE_PAIR, title: null });

    const withCat = { mode: "human" as const, category: "place" as const, q: "", pair: { guesser: FREE_PAIR.guesser, answerer: paid.answerer }, title: null };
    const u = homeUrl(withCat);
    expect(u).toMatch(/^\/\?m=you&c=place&a=.+$/);
    expect(u).not.toContain("g=");
    expect(parseHome(u)).toEqual(withCat);
  });
  it("drops search query and title in You vs AI mode", () => {
    expect(parseHome("/?m=you&c=place&q=paris&t=Paris")).toEqual({ mode: "human", category: "place", q: "", pair: FREE_PAIR, title: null });
  });
});

describe("Again after a game", () => {
  it("keeps a paid pair in the link, and is plain Home for the free pair or unknown models", () => {
    expect(parseHome(pairHome(paid.guesser, paid.answerer))).toEqual({ mode: "ai", category: null, q: "", pair: paid, title: null });
    expect(pairHome(FREE_PAIR.guesser, FREE_PAIR.answerer)).toBe("/");
    expect(pairHome("gone/model", paid.answerer)).toBe("/");
  });
  it("returns to You vs AI keeping the answerer", () => {
    expect(pairHome("human", FREE_PAIR.answerer)).toBe("/?m=you");
    expect(parseHome(pairHome("human", paid.answerer))).toEqual({
      mode: "human",
      category: null,
      q: "",
      pair: { guesser: FREE_PAIR.guesser, answerer: paid.answerer },
      title: null,
    });
    expect(pairHome("human", "gone/model")).toBe("/?m=you");
  });
});
