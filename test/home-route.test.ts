import { describe, expect, it } from "vitest";
import { homeUrl, parseHome } from "../web/src/lib/homeRoute";

describe("Home in the URL", () => {
  it("defaults bare / to Me (human) mode", () => {
    expect(homeUrl({ mode: "human", category: null, q: "", title: null })).toBe("/");
    expect(homeUrl({ category: null, q: "", title: null })).toBe("/");
    expect(parseHome("/")).toEqual({ mode: "human", category: null, q: "", title: null });
  });
  it("round-trips Me mode with category and keeps legacy /?m=you URLs working", () => {
    expect(homeUrl({ mode: "human", category: "place", q: "", title: null })).toBe("/?c=place");
    expect(parseHome("/?c=place")).toEqual({ mode: "human", category: "place", q: "", title: null });
    expect(parseHome("/?m=you")).toEqual({ mode: "human", category: null, q: "", title: null });
    expect(parseHome("/?m=you&c=place")).toEqual({ mode: "human", category: "place", q: "", title: null });
    expect(parseHome("/?m=you&c=place&q=paris&t=Paris&a=openai/gpt-5.6-sol")).toEqual({
      mode: "human",
      category: "place",
      q: "",
      title: null,
    });
  });
  it("round-trips AI mode with category, search, and chosen article", () => {
    expect(homeUrl({ mode: "ai", category: null, q: "", title: null })).toBe("/?m=ai");
    expect(parseHome("/?m=ai")).toEqual({ mode: "ai", category: null, q: "", title: null });
    const s = { mode: "ai" as const, category: "place" as const, q: "eiff", title: "Eiffel Tower" };
    const h = homeUrl(s);
    expect(h).toBe("/?m=ai&c=place&q=eiff&t=Eiffel+Tower");
    expect(parseHome(h)).toEqual(s);
  });
  it("keeps odd characters in the search", () => {
    const s = { mode: "ai" as const, category: "food" as const, q: "mac & cheese #1?", title: null };
    expect(parseHome(homeUrl(s))).toEqual(s);
  });
  it("drops invalid values and ignores stale model query params", () => {
    expect(parseHome("/?c=vehicle&q=car&t=Car")).toEqual({ mode: "human", category: null, q: "", title: null });
    expect(parseHome("/?c=place&q=paris&t=Paris")).toEqual({ mode: "human", category: "place", q: "", title: null });
    expect(parseHome("/?m=ai&c=vehicle&q=car&t=Car")).toEqual({ mode: "ai", category: null, q: "", title: null });
    expect(parseHome("/?m=ai&c=place&q=&t=")).toEqual({ mode: "ai", category: "place", q: "", title: null });
    expect(parseHome("/?m=ai&c=place&g=anthropic/claude-opus-5.5&a=openai/gpt-5.6-sol")).toEqual({
      mode: "ai",
      category: "place",
      q: "",
      title: null,
    });
    expect(parseHome("/?m=other").mode).toBe("human");
  });
});
