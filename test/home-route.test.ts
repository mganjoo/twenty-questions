import { describe, expect, it } from "vitest";
import { homeUrl, parseHome } from "../web/src/lib/homeRoute";

describe("Home in the URL", () => {
  it("is bare / when nothing is picked", () => {
    expect(homeUrl({ mode: "ai", category: null, q: "", title: null })).toBe("/");
    expect(parseHome("/")).toEqual({ mode: "ai", category: null, q: "", title: null });
  });
  it("round-trips category, search, and chosen article", () => {
    const s = { mode: "ai" as const, category: "place" as const, q: "eiff", title: "Eiffel Tower" };
    const h = homeUrl(s);
    expect(h).toBe("/?c=place&q=eiff&t=Eiffel+Tower");
    expect(parseHome(h)).toEqual(s);
  });
  it("keeps odd characters in the search", () => {
    const s = { mode: "ai" as const, category: "food" as const, q: "mac & cheese #1?", title: null };
    expect(parseHome(homeUrl(s))).toEqual(s);
  });
  it("drops invalid values and ignores stale model query params", () => {
    expect(parseHome("/?c=vehicle&q=car&t=Car")).toEqual({ mode: "ai", category: null, q: "", title: null });
    expect(parseHome("/?c=place&q=&t=")).toEqual({ mode: "ai", category: "place", q: "", title: null });
    expect(parseHome("/?c=place&g=anthropic/claude-opus-5.5&a=openai/gpt-5.6-sol")).toEqual({
      mode: "ai",
      category: "place",
      q: "",
      title: null,
    });
    expect(parseHome("/?m=other").mode).toBe("ai");
  });
  it("round-trips You vs AI mode and drops search, title, and stale model params", () => {
    expect(homeUrl({ mode: "human", category: null, q: "", title: null })).toBe("/?m=you");
    expect(homeUrl({ mode: "human", category: "place", q: "", title: null })).toBe("/?m=you&c=place");
    expect(parseHome("/?m=you")).toEqual({ mode: "human", category: null, q: "", title: null });
    expect(parseHome("/?m=you&c=place")).toEqual({ mode: "human", category: "place", q: "", title: null });
    expect(parseHome("/?m=you&c=place&q=paris&t=Paris&a=openai/gpt-5.6-sol")).toEqual({
      mode: "human",
      category: "place",
      q: "",
      title: null,
    });
  });
});
