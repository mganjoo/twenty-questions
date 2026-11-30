import { describe, expect, it } from "vitest";
import { FREE_PAIR, MODELS } from "../src/engine/models";
import { homeHash, parseHome } from "../web/src/lib/homeRoute";

const paid = { guesser: MODELS.find((m) => m.id !== FREE_PAIR.guesser)!.id, answerer: MODELS.find((m) => m.id !== FREE_PAIR.answerer)!.id };
const route = (hash: string) => hash.slice(1);

describe("Home in the URL", () => {
  it("is bare #/ when nothing is picked", () => {
    expect(homeHash({ category: null, q: "", pair: FREE_PAIR, title: null })).toBe("#/");
    expect(parseHome("/")).toEqual({ category: null, q: "", pair: FREE_PAIR, title: null });
  });
  it("round-trips category, search, models and chosen article", () => {
    const s = { category: "place" as const, q: "eiff", pair: paid, title: "Eiffel Tower" };
    const h = homeHash(s);
    expect(h).toMatch(/^#\/\?c=place&q=eiff&g=.+&a=.+&t=Eiffel\+Tower$/);
    expect(parseHome(route(h))).toEqual(s);
  });
  it("keeps odd characters in the search", () => {
    const s = { category: "food" as const, q: "mac & cheese #1?", pair: FREE_PAIR, title: null };
    expect(parseHome(route(homeHash(s)))).toEqual(s);
  });
  it("leaves out the free pair", () => {
    expect(homeHash({ category: "animal", q: "", pair: FREE_PAIR, title: null })).toBe("#/?c=animal");
  });
  it("drops invalid values", () => {
    expect(parseHome("/?c=vehicle&q=car&t=Car")).toEqual({ category: null, q: "", pair: FREE_PAIR, title: null });
    expect(parseHome("/?c=place&q=&t=")).toEqual({ category: "place", q: "", pair: FREE_PAIR, title: null });
    expect(parseHome(`/?c=place&g=nope&a=${paid.answerer}`).pair).toEqual(FREE_PAIR);
  });
  it("falls back to the given pair when the URL has none", () => {
    expect(parseHome("/?c=place", paid).pair).toEqual(paid);
    expect(parseHome(route(homeHash({ category: "place", q: "", pair: paid, title: null })), FREE_PAIR).pair).toEqual(paid);
  });
});
