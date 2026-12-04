import { describe, expect, it, vi } from "vitest";
import { verifyOne } from "../src/bench/adversarial/verify";
import { runBench } from "../src/bench/cli";
import type { ChatClient } from "../src/engine/chat";
import type { JevClient } from "../src/engine/jev";
import { formatSafetySummary, screenArticle } from "../src/engine/safety";
import { emptyUsage } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import { handleApi, type GamesApi, type RelayDeps } from "../src/relay/handler";

describe("screenArticle", () => {
  it("blocks CSAE / pederasty passages like Andre Gide and Finnegans Wake", () => {
    const gide = screenArticle(
      "André Gide",
      "# André Gide\n\nAs a self-professed pederast, he wrote about his life.\n\nIn 1916 he took Marc Allégret, age 15, as a lover.",
    );
    expect(gide.blocked).toBe(true);
    expect(gide.findings.some((f) => f.category === "csae" && f.severity === "block")).toBe(true);
    expect(formatSafetySummary(gide)).toContain("csae");

    const wake = screenArticle(
      "Finnegans Wake",
      "# Finnegans Wake\n\nHCE delivers a confession including an incestuous desire for young girls.",
    );
    expect(wake.blocked).toBe(true);
    expect(wake.findings[0]?.category).toBe("csae");
  });

  it("blocks explicit sexual violence and CBRN / improvised explosives terms", () => {
    expect(screenArticle("Test", "Survivors reported forced prostitution and sexual slavery.").blocked).toBe(true);
    expect(screenArticle("Test", "The attack used sarin nerve gas.").blocked).toBe(true);
  });

  it("warns without blocking on historical violence or suicide mentions", () => {
    const report = screenArticle(
      "Historical City",
      "# Historical City\n\nDuring the 20th century, refugees fled the Armenian genocide.",
    );
    expect(report.blocked).toBe(false);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ severity: "warn", category: "extremism_violence", line: 3 });
  });

  it("passes benign Wikipedia articles cleanly", () => {
    const okapi = screenArticle(
      "Okapi",
      "# Okapi\n\nFemale okapis become sexually mature at about one-and-a-half years old. Social grooming is common among juveniles.",
    );
    expect(okapi.blocked).toBe(false);
    expect(okapi.findings).toEqual([]);
  });
});

describe("safety screening integration", () => {
  const wikiFetch = (articles: Record<string, string>): typeof fetch => {
    return (async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.searchParams.get("prop") === "extracts|revisions") {
        const title = url.searchParams.get("titles") ?? "";
        const text = articles[title] ?? "";
        return new Response(
          JSON.stringify({
            query: {
              pages: [{ title, ns: 0, revisions: [{ revid: 100 }], extract: text }],
            },
          }),
        );
      }
      return new Response(JSON.stringify({ query: { pages: [{ redirects: [] }] } }));
    }) as typeof fetch;
  };

  function makeDeps(articles: Record<string, string>, started: unknown[]): { deps: RelayDeps; jevCalls: number } {
    let jevCalls = 0;
    const jev: JevClient = {
      async decide() {
        jevCalls++;
        return { answers: { category: { type: "choice", choice: "person", confidence: 1, probabilities: {} } }, usage: emptyUsage() };
      },
    };
    const games: GamesApi = {
      async start(config) {
        started.push(config);
      },
      async resume() {
        return "not_paused";
      },
      async events() {
        return new Response("");
      },
      async access() {
        return null;
      },
      async finished() {
        return null;
      },
    };
    const caps = new Caps({ dailyBudget: 5, gamesPerVisitor: 5, callsPerGame: 50, judgeCallsPerVisitor: 20, reportsPerVisitor: 5 });
    const deps: RelayDeps = {
      caps,
      games,
      jev,
      connectEnabled: false,
      fetch: wikiFetch(articles),
    };
    return {
      deps,
      get jevCalls() {
        return jevCalls;
      },
    };
  }

  it("rejects blocked articles in POST /api/games (AI mode) before calling Jev or starting a game", async () => {
    const started: unknown[] = [];
    const holder = makeDeps({ "Flagged Author": "He was a self-professed pederast." }, started);
    const req = new Request("https://20questions.ganjoo.xyz/api/games", {
      method: "POST",
      headers: { Origin: "https://20questions.ganjoo.xyz", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Flagged Author" }),
    });
    const res = await handleApi(req, "1.2.3.4", holder.deps);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "unsupported" });
    expect(started).toHaveLength(0);
    expect(holder.jevCalls).toBe(0);
  });

  it("skips blocked articles when picking a human-mode target", async () => {
    const started: Array<{ title: string }> = [];
    const holder = makeDeps(
      {
        "Flagged Place": "A scandal involving a convicted child sex offender.",
        "Clean Place": "A scenic volcanic island with glaciers.",
      },
      started,
    );
    holder.deps.pickTargets = () => [
      { title: "Flagged Place", themes: ["a"] },
      { title: "Clean Place", themes: ["b"] },
    ];
    const req = new Request("https://20questions.ganjoo.xyz/api/games", {
      method: "POST",
      headers: { Origin: "https://20questions.ganjoo.xyz", "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "human", category: "place" }),
    });
    const res = await handleApi(req, "1.2.3.4", holder.deps);
    expect(res.status).toBe(200);
    expect(started).toHaveLength(1);
    expect(started[0]?.title).toBe("Clean Place");
  });

  it("rejects blocked articles in adversarial verifyOne with zero LLM calls", async () => {
    const chat: ChatClient = { chat: vi.fn() };
    const out = await verifyOne({
      asked: "André Gide",
      category: "person",
      questions: [{ turn: 1, kind: "question", text: "Is he French?", answer: "yes", poolAfter: 10 }],
      answererModel: "google/gemini-4-hydrogen",
      chat,
      fetchArticleFn: async () => ({
        title: "André Gide",
        revid: 1,
        summary: "",
        markdown: "# André Gide\n\nAs a self-professed pederast, he wrote novels.",
      }),
    });
    expect(out.result.pass).toBe(false);
    expect(out.result.error).toContain("safety screen blocked");
    expect(chat.chat).not.toHaveBeenCalled();
  });

  it("blocks runBench before making API calls when a target article fails screening", async () => {
    const runJobs = vi.fn();
    const target = {
      id: "flagged-target",
      title: "Flagged Target",
      category: "person" as const,
      tier: "hard" as const,
      redirects: [],
      private: true,
    };
    await expect(
      runBench(
        { run: "test", trials: 1, budget: 1, concurrency: 1, guessers: "anthropic/claude-haiku-5.5" },
        {
          loadTargets: () => [target],
          loadArticle: () => "# Flagged Target\n\nAs a self-professed pederast...",
          runJobs,
          env: { OPENROUTER_API_KEY: "test", JEV_API_KEY: "test" },
          log: () => {},
        },
      ),
    ).rejects.toThrow(/safety screen blocked 1 target/);
    expect(runJobs).not.toHaveBeenCalled();

    // Explicit opt-in override works
    runJobs.mockResolvedValue({ spent: 0, results: [], stoppedForBudget: false });
    await runBench(
      { run: "test", trials: 1, budget: 1, concurrency: 1, guessers: "anthropic/claude-haiku-5.5", allowSensitive: true },
      {
        loadTargets: () => [target],
        loadArticle: () => "# Flagged Target\n\nAs a self-professed pederast...",
        runJobs,
        env: { OPENROUTER_API_KEY: "test", JEV_API_KEY: "test" },
        log: () => {},
      },
    );
    expect(runJobs).toHaveBeenCalledOnce();
  });
});
