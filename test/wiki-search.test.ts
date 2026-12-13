import { describe, expect, it } from "vitest";
import { searchArticles } from "../src/engine/wiki";
import { thumbStyle } from "../web/src/screens/Play";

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

  it("requests non-free page images (pilicense=any) and matching pilimit so creative-work posters load", async () => {
    let seenUrl = "";
    const thumb = "https://upload.wikimedia.org/wikipedia/en/d/db/The_Menu_%282022_film%29.jpg";
    const fetchFn = (async (input: RequestInfo | URL) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          query: {
            pages: [
              {
                index: 1,
                title: "The Menu",
                description: "Film by Mark Mylod",
                thumbnail: { source: thumb },
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const hits = await searchArticles("The Menu", fetchFn, 8);
    const params = new URL(seenUrl).searchParams;
    expect(params.get("pilicense")).toBe("any");
    expect(params.get("pilimit")).toBe("8");
    expect(params.get("pithumbsize")).toBe("250");
    expect(hits).toEqual([{ title: "The Menu", description: "Film by Mark Mylod", thumbnail: thumb }]);
  });
});

describe("thumbStyle", () => {
  it("returns undefined without a URL and quotes CSS url() safely for special characters", () => {
    expect(thumbStyle(undefined)).toBeUndefined();
    expect(thumbStyle("https://example.com/The_Menu_(2022_film).jpg")).toEqual({
      backgroundImage: 'url("https://example.com/The_Menu_(2022_film).jpg")',
    });
    expect(thumbStyle('https://example.com/a"b\\c.jpg')).toEqual({
      backgroundImage: 'url("https://example.com/a\\"b\\\\c.jpg")',
    });
  });
});
