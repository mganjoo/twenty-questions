import { describe, expect, it } from "vitest";
import { CATEGORIES, type Category } from "../src/engine/types";
import { ALPHABETICAL, WHY_NO_MATCH, hitsView, noMatches, pickCategory, searchPlaceholder, withArticle } from "../web/src/lib/categories";

const hit = (title: string) => ({ title });

describe("Home categories", () => {
  it("lists every category alphabetically", () => {
    expect(ALPHABETICAL).toEqual(["animal", "creative work", "fictional character", "food", "person", "place"]);
    expect([...ALPHABETICAL].sort()).toEqual([...CATEGORIES].sort());
  });

  it("puts the right article in every placeholder", () => {
    const want: Record<Category, string> = {
      animal: "Type an animal for the bot to guess",
      "creative work": "Type a creative work for the bot to guess",
      "fictional character": "Type a fictional character for the bot to guess",
      food: "Type a food for the bot to guess",
      person: "Type a person for the bot to guess",
      place: "Type a place for the bot to guess",
    };
    for (const c of CATEGORIES) expect(searchPlaceholder(c, false)).toBe(want[c]);
    expect(withArticle("animal")).toBe("an animal");
    expect(searchPlaceholder("animal", true)).toBe("Connect OpenRouter to play");
    expect(searchPlaceholder("animal", true, true)).toBe("Connect OpenRouter to play");
    expect(searchPlaceholder("animal", true, false)).toBe("Type an animal for the bot to guess");
  });

  it("names the category in the plural when nothing matches", () => {
    const want: Record<Category, string> = {
      animal: "No animals match “tig”",
      "creative work": "No creative works match “tig”",
      "fictional character": "No fictional characters match “tig”",
      food: "No foods match “tig”",
      person: "No people match “tig”",
      place: "No places match “tig”",
    };
    for (const c of CATEGORIES) expect(noMatches(c, " tig ")).toBe(want[c]);
  });

  it("explains the Wikipedia-only source in one plain sentence", () => {
    expect(WHY_NO_MATCH).toBe("Things come from English Wikipedia for now, so every answer can be checked against the same article.");
  });

  it("swapping category clears the search", () => {
    expect(pickCategory({ category: "animal", q: "tig" }, "person")).toEqual({ category: "person", q: "" });
  });

  it("clearing goes back to no category and clears the search", () => {
    expect(pickCategory({ category: "animal", q: "tig" }, null)).toEqual({ category: null, q: "" });
  });
});

describe("hitsView", () => {
  const base = { category: "animal" as Category, q: "tig", searchedFor: "tig", failed: false };
  const hits = [hit("Tiger"), hit("Tiger Woods"), hit("Tibet"), hit("Tiger shark")];

  it("shows only hits classified into the picked category", () => {
    const cats = { Tiger: "animal", "Tiger Woods": "person", Tibet: null, "Tiger shark": "animal" } as const;
    expect(hitsView({ ...base, hits, cats })).toEqual({ kind: "rows", rows: [hit("Tiger"), hit("Tiger shark")] });
  });

  it("thinks while classification is pending and nothing qualifies yet", () => {
    expect(hitsView({ ...base, hits, cats: {} })).toEqual({ kind: "thinking" });
    expect(hitsView({ ...base, hits, cats: { Tiger: "person" } })).toEqual({ kind: "thinking" });
  });

  it("thinks while the search for the current text is in flight", () => {
    expect(hitsView({ ...base, q: "tige", hits, cats: { Tiger: "person", "Tiger Woods": "person", Tibet: null, "Tiger shark": null } })).toEqual({
      kind: "thinking",
    });
  });

  it("says nothing matched once everything is classified elsewhere", () => {
    const cats = { Tiger: "person", "Tiger Woods": "person", Tibet: null, "Tiger shark": null } as const;
    expect(hitsView({ ...base, hits, cats })).toEqual({ kind: "empty", text: "No animals match “tig”" });
    expect(hitsView({ ...base, hits: [], cats: {} })).toEqual({ kind: "empty", text: "No animals match “tig”" });
  });

  it("shows nothing without a query and says so when classifying failed", () => {
    expect(hitsView({ ...base, q: " ", hits, cats: {} })).toEqual({ kind: "none" });
    expect(hitsView({ ...base, hits, cats: {}, failed: true })).toEqual({ kind: "failed" });
  });
});
