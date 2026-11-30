import { describe, expect, it } from "vitest";
import { searchArticles, titleMatches } from "../src/engine/wiki";

describe("titleMatches", () => {
  it.each([
    ["amar chitra", "Amar Chitra Katha", true],
    ["amar chitra", "Mahabharata (comics)", false],
    ["amar chitra", "Architrave", false],
    ["amar chitra", "Amar Mitra", false],
    ["obama", "Barack Obama", true],
    ["einstein", "Albert Einstein", true],
    ["pele", "Pelé", true],
    ["beatles", "The Beatles' rooftop concert", true],
    ["abraham lin", "Abraham Lincoln", true],
    ["einstien", "Albert Einstein", false],
  ])("%s vs %s is %s", (query, title, expected) => {
    expect(titleMatches(query, title)).toBe(expected);
  });

  it("ignores case and punctuation in the query", () => {
    expect(titleMatches("MAHABHARATA comics", "Mahabharata (comics)")).toBe(true);
    expect(titleMatches("beatles'", "The Beatles")).toBe(true);
  });

  it("rejects an empty query", () => {
    expect(titleMatches("  ", "Anything")).toBe(false);
  });
});

describe("searchArticles", () => {
  const page = (index: number, title: string, description = "") => ({ index, title, description });
  // Shaped like the real "amar chitra" response: a redirect target and fuzzy matches mixed in.
  const response = {
    query: {
      pages: [
        page(1, "Mahabharata (comics)", "Comic book series published by Amar Chitra Katha Private Limited"),
        page(2, "Amar Chitra Katha", "Indian comic book publisher"),
        page(3, "Architrave", "Beam in classical architecture"),
        page(4, "Amar Mitra", "Bengali film director"),
        page(5, "Amarchinta", "Village in India"),
        page(6, "Transhumanist politics", "Political movement"),
      ],
    },
  };

  it("keeps only hits whose title matches the query", async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string) => {
      seen.push(url);
      return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const hits = await searchArticles("amar chitra", fetchFn, 6);
    expect(hits.map((h) => h.title)).toEqual(["Amar Chitra Katha"]);
    expect(new URL(seen[0]!).searchParams.get("gpslimit")).toBe("18");
  });

  it("trims to limit after filtering, keeping Wikipedia's order", async () => {
    const many = {
      query: {
        pages: [page(1, "Abraham Lincoln"), page(2, "Abraham Lincoln bibliography"), page(3, "Abraham Lincoln Bridge"), page(4, "Abraham Lincoln High School")],
      },
    };
    const fetchFn = (async () =>
      new Response(JSON.stringify(many), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const hits = await searchArticles("abraham lin", fetchFn, 2);
    expect(hits.map((h) => h.title)).toEqual(["Abraham Lincoln", "Abraham Lincoln bibliography"]);
  });
});
