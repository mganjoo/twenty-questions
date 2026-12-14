import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runJobs, type RunOptions } from "../src/bench/runner";
import { emptyUsage } from "../src/engine/types";
import { ScriptedClient, reply, toolCall } from "./helpers";

const target = { id: "paris", title: "Paris", category: "place", revid: 1, redirects: [], private: true };

function setup() {
  const ask = reply(null, [toolCall("ask_question", { question: "In Europe?" })]);
  ask.message.reasoning = "internal notes";
  ask.message.reasoning_details = [{ type: "reasoning.encrypted", data: "signature" }];
  const chat = new ScriptedClient([
    ask, reply("Yes\nParis is in Europe [L1]."),
    reply(null, [toolCall("make_guess", { guess: "Madrid" })]),
    reply(null, [toolCall("make_guess", { guess: "Paris" })]),
  ]);
  const options: RunOptions = {
    run: "fresh-test", jobs: [{ target, guesser: "google/gemini-4-neon", effortSchedule: "medium>high@3", trial: 1 }],
    freshTurns: true, revealCategory: false, maxTurns: 3, budget: 1, concurrency: 1, chat,
    jev: { async decide() {
      return { answers: { same_entity: { type: "noul", noul: 0.01 } }, usage: emptyUsage() };
    } },
    log: () => {}, writeJson: () => {}, loadArticle: () => "# Paris\nParis is in Europe.",
    resultPath: () => "/nonexistent/fresh-test.json",
  };
  return { chat, options };
}

describe("fresh guesser turns", () => {
  it("carries public moves, usage and effort across requests without leaking answerer notes or reasoning", async () => {
    const { chat, options } = setup();
    const { results } = await runJobs(options);
    expect(results[0]).toMatchObject({ freshTurns: true, outcome: "won", turnsUsed: 3, usage: { guesser: { calls: 3 } } });
    expect(results[0]?.guesserCalls?.map(c => c.turn)).toEqual([1, 2, 3]);
    const guesses = chat.requests.filter(r => r.model === options.jobs[0]!.guesser);
    expect(guesses.map(r => r.reasoningEffort)).toEqual(["medium", "medium", "high"]);
    const last = guesses[2]!.messages;
    expect(last.map(m => m.role)).toEqual(["system", "user"]);
    expect(last[1]?.content).toContain("1. Q: In Europe? -> Yes.");
    expect(last[1]?.content).toContain("2. Guess: Madrid -> No, that's not it.");
    expect(last[1]?.content).toContain("1 turn left");
    expect(JSON.stringify(last)).not.toMatch(/Paris|signature|internal notes|category: place/);
  });

  it("prevents resuming a fresh run as a continuous loop or vice versa", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tq-fresh-"));
    try {
      const runMetaPath = join(dir, "run.meta.json");
      const { options, chat } = setup();
      for (const freshTurns of [true, false]) {
        writeFileSync(runMetaPath, JSON.stringify({ freshTurns }));
        await expect(runJobs({ ...options, runMetaPath, freshTurns: !freshTurns })).rejects.toThrow("separate --run");
      }
      expect(chat.requests).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps tool results and signatures by default", async () => {
    const { chat, options } = setup();
    await runJobs({ ...options, freshTurns: false });
    expect(chat.requests[2]!.messages.map(m => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(JSON.stringify(chat.requests[2]!.messages)).toContain("signature");
  });
});
