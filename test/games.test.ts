import { describe, expect, it } from "vitest";
import type { JevClient } from "../src/engine/jev";
import { emptyUsage } from "../src/engine/types";
import { FREE_PAIR } from "../src/engine/models";
import { Caps, DEFAULT_LIMITS } from "../src/relay/caps";
import { handleApi } from "../src/relay/handler";
import type { GameConfig } from "../src/server/runner";

const ARTICLES: Record<string, string> = {
  "Eiffel Tower": "The Eiffel Tower is a wrought-iron lattice tower in Paris.\n\n== History ==\nBuilt for the 1889 fair.",
  "Tuesday": "Tuesday is the day of the week between Monday and Wednesday.",
};

const wikipedia = (async (url: string) => {
  const u = new URL(url);
  const title = u.searchParams.get("titles")!;
  const extract = ARTICLES[title];
  if (u.searchParams.get("prop") === "redirects") {
    return Response.json({ query: { pages: [{ title, redirects: [{ title: "Tour Eiffel" }] }] } });
  }
  return Response.json({ query: { pages: [extract ? { title, revisions: [{ revid: 42 }], extract } : { title, missing: true }] } });
}) as unknown as typeof fetch;

// Jev puts the Eiffel Tower in a category and nothing else.
const jev: JevClient = {
  async decide(state: any) {
    const choice = state.title === "Eiffel Tower" ? "place" : "unsupported";
    return { answers: { category: { type: "choice", choice, confidence: 0.9, probabilities: {} } }, usage: emptyUsage() };
  },
};

function setup(caps = new Caps()) {
  const started: GameConfig[] = [];
  const post = (body: unknown) =>
    handleApi(new Request("https://x/api/games", { method: "POST", headers: { Origin: "https://x" }, body: JSON.stringify(body) }), "1.2.3.4", {
      caps,
      jev,
      fetch: wikipedia,
      games: { start: async (c) => void started.push(c), resume: async () => "not_paused", events: async () => new Response(""), access: async () => null, finished: async () => null },
    });
  return { post, started, caps };
}

describe("POST /api/games", () => {
  it("starts a free game from the server's own copy of the article", async () => {
    const { post, started, caps } = setup();
    const res = await post({ title: "Eiffel Tower", reveal: true, summary: "ignored", category: "person", ...FREE_PAIR });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(started).toEqual([
      expect.objectContaining({
        id,
        title: "Eiffel Tower",
        revid: 42,
        category: "place",
        redirects: ["Tour Eiffel"],
        revealCategory: true,
        guesser: FREE_PAIR.guesser,
        answerer: FREE_PAIR.answerer,
        payer: { kind: "free", visitor: "1.2.3.4" },
      }),
    ]);
    expect(started[0]!.article).toContain("wrought-iron lattice tower");
    expect(caps.status("1.2.3.4").gamesLeft).toBe(4);
  });

  it("rejects a title Jev won't classify, without using up a game", async () => {
    const { post, started, caps } = setup();
    const res = await post({ title: "Tuesday", reveal: true });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "unsupported", message: "That one can't be played." });
    expect(started).toHaveLength(0);
    expect(caps.status("1.2.3.4").gamesLeft).toBe(5);
  });

  it("rejects titles with no article, and empty titles", async () => {
    const { post } = setup();
    expect((await post({ title: "Nowhere Tower" })).status).toBe(404);
    expect((await post({ title: "  " })).status).toBe(400);
  });

  it("stops at gamesPerVisitor and when the daily budget is gone", async () => {
    const { post, caps } = setup(new Caps({ dailyBudget: 1, gamesPerVisitor: 2, callsPerGame: 45, judgeCallsPerVisitor: 50, reportsPerVisitor: 10 }));
    expect((await post({ title: "Eiffel Tower" })).status).toBe(200);
    expect((await post({ title: "Eiffel Tower" })).status).toBe(200);
    const third = await post({ title: "Eiffel Tower" });
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ error: "visitor_limit" });

    const other = setup();
    other.caps.addCost(5);
    expect(await (await other.post({ title: "Eiffel Tower" })).json()).toMatchObject({ error: "daily_budget" });
    expect(caps.status("1.2.3.4").gamesLeft).toBe(0);
  });

  it("refuses any pair but the free one without a key, without using up a game", async () => {
    const { post, started, caps } = setup();
    for (const pair of [
      { guesser: "anthropic/claude-opus-5.5", answerer: FREE_PAIR.answerer },
      { guesser: FREE_PAIR.answerer, answerer: FREE_PAIR.guesser },
    ]) {
      const res = await post({ title: "Eiffel Tower", ...pair });
      expect(res.status).toBe(402);
      expect(await res.json()).toMatchObject({ error: "needs_key" });
    }
    expect(started).toHaveLength(0);
    expect(caps.status("1.2.3.4").gamesLeft).toBe(5);
  });

  it("refuses model ids that aren't in the list", async () => {
    const { post, started } = setup();
    for (const pair of [
      { guesser: "openai/gpt-4o", answerer: FREE_PAIR.answerer },
      { guesser: FREE_PAIR.guesser, answerer: 7 },
    ]) {
      const res = await post({ title: "Eiffel Tower", ...pair });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "bad_model" });
    }
    expect(started).toHaveLength(0);
  });
});

describe("free tier limits", () => {
  it("spends up to $2 a day", () => {
    expect(DEFAULT_LIMITS.dailyBudget).toBe(2);
    const caps = new Caps();
    caps.addCost(1.5);
    expect(caps.budgetLeft()).toBe(true);
    caps.addCost(0.5);
    expect(caps.budgetLeft()).toBe(false);
  });
});
