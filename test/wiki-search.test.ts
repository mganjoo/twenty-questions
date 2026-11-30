import { describe, expect, it } from "vitest";
import { searchArticles } from "../src/engine/wiki";

describe("searchArticles", () => {
  it("keeps hits reached through a redirect, so narrowing searches still find the article", async () => {
    // Wikipedia resolves the redirect "Becoming Michelle Obama" to the book's own page.
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          query: {
            pages: [{ index: 1, title: "Becoming (book)", description: "2018 memoir by Michelle Obama" }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const hits = await searchArticles("becoming michelle", fetchFn);
    expect(hits.map((h) => h.title)).toEqual(["Becoming (book)"]);
  });
});
