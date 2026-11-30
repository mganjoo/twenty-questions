// A stand-in for OpenRouter (sign-in, key info, chat) and Jev, for tests and
// for `cf dev` (see fake-upstream-server.ts). Routes, relative to its base:
//   GET  /auth                          consent page: approves at once, back to callback_url
//   POST /openrouter/auth/keys          code → key
//   GET  /openrouter/key                the key's limit, remaining credit and expiry
//   POST /openrouter/chat/completions   a scripted guesser and answerer
//   POST /jev/v1/systemone              classifies everything as a place; guesses are judged wrong
// Keys can be made to fail afterwards, to test what happens mid-game.

export type KeyStatus = "ok" | "invalid" | "out_of_credit";

import { NOTE_MODEL } from "../src/engine/models";
import { RECAP_SYSTEM } from "../src/engine/recap";

interface IssuedKey {
  status: KeyStatus;
  limit: number | null;
  expiresAt: string | null;
  userId: string;
}

export interface KeyTerms {
  limit?: number | null;
  expiresAt?: string | null;
  userId?: string;
}

export class FakeUpstream {
  readonly keys = new Map<string, IssuedKey>();
  readonly authRequests: URLSearchParams[] = [];
  readonly chatKeys: string[] = [];
  private codes = new Map<string, { challenge: string; terms: KeyTerms }>();
  private n = 0;
  // What the next sign-in's consent screen hands back.
  next: KeyTerms = {};
  // The guesser asks this many questions, then guesses `guess`.
  questions = 3;
  guess = "Paris";

  constructor(private readonly now: () => number = Date.now) {}

  setStatus(status: KeyStatus, key?: string) {
    for (const [k, v] of this.keys) if (!key || k === key) v.status = status;
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => this.handle(new Request(input, init))) as typeof fetch;

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "");
    if (req.method === "GET" && path.endsWith("/auth")) return this.consent(url);
    if (req.method === "POST" && path.endsWith("/openrouter/auth/keys")) return this.exchange(await req.json());
    const key = (req.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
    if (req.method === "GET" && path.endsWith("/openrouter/key")) return this.keyInfo(key);
    if (req.method === "POST" && path.endsWith("/openrouter/chat/completions")) return this.chat(key, await req.json());
    if (req.method === "POST" && path.endsWith("/jev/v1/systemone")) return this.jev(await req.json());
    return new Response("not found", { status: 404 });
  }

  private consent(url: URL): Response {
    const q = url.searchParams;
    this.authRequests.push(q);
    const code = `code_${++this.n}`;
    this.codes.set(code, { challenge: q.get("code_challenge") ?? "", terms: this.next });
    const back = new URL(q.get("callback_url")!);
    back.searchParams.set("code", code);
    if (q.has("state")) back.searchParams.set("state", q.get("state")!);
    return new Response(null, { status: 302, headers: { Location: back.toString() } });
  }

  private async exchange(body: { code?: string; code_verifier?: string }): Promise<Response> {
    const c = this.codes.get(body.code ?? "");
    if (!c) return Response.json({ error: { code: 400, message: "bad code" } }, { status: 400 });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.code_verifier ?? ""));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (challenge !== c.challenge) return Response.json({ error: { code: 403, message: "bad verifier" } }, { status: 403 });
    this.codes.delete(body.code!);
    const key = `sk-or-v1-fake-${++this.n}-${crypto.randomUUID()}`;
    const t = c.terms;
    this.keys.set(key, {
      status: "ok",
      limit: t.limit === undefined ? 2 : t.limit,
      expiresAt: t.expiresAt === undefined ? new Date(this.now() + 24 * 3600_000).toISOString() : t.expiresAt,
      userId: t.userId ?? "user_1",
    });
    return Response.json({ key, user_id: t.userId ?? "user_1" });
  }

  private keyInfo(key: string): Response {
    const k = this.keys.get(key);
    if (!k || k.status === "invalid") return Response.json({ error: { code: 401, message: "User not found." } }, { status: 401 });
    const remaining = k.status === "out_of_credit" ? 0 : k.limit;
    return Response.json({ data: { label: "20 Questions", limit: k.limit, limit_remaining: remaining, usage: 0, expires_at: k.expiresAt } });
  }

  private chat(key: string, body: { model: string; messages: Array<{ role: string }>; tools?: Array<{ function: { name: string } }> }): Response {
    const k = this.keys.get(key);
    // The site's own key in dev is whatever's in .dev.vars, or nothing; let it through.
    if (key.startsWith("sk-or-v1-fake-")) {
      if (!k || k.status === "invalid") return Response.json({ error: { code: 401, message: "User not found." } }, { status: 401 });
      if (k.status === "out_of_credit") return Response.json({ error: { code: 402, message: "Insufficient credits" } }, { status: 402 });
    }
    this.chatKeys.push(key);
    const usage = { prompt_tokens: 100, completion_tokens: 10, cost: 0.0001 };
    const guesser = body.tools?.some((t) => t.function.name === "ask_question");
    let message: Record<string, unknown>;
    if (guesser) {
      const asked = body.messages.filter((m) => m.role === "tool").length;
      const id = `call_${++this.n}`;
      message =
        asked < this.questions
          ? { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "ask_question", arguments: JSON.stringify({ question: `Is it question ${asked + 1}?` }) } }] }
          : { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "make_guess", arguments: JSON.stringify({ guess: this.guess }) } }] };
    } else if ((body.messages[0] as { content?: unknown })?.content === RECAP_SYSTEM) {
      message = { role: "assistant", content: "Asking about Europe first paid off. A few questions in, a capital city was the safe bet, and the first guess landed." };
    } else if (body.model === NOTE_MODEL && !body.tools) {
      // Article notes (the answerer can be the same model, but it has a bash tool): one on odd questions, none on even ones.
      const asked = JSON.stringify(body.messages.at(-1) ?? "").match(/question (\d+)/)?.[1];
      message = { role: "assistant", content: Number(asked) % 2 ? `A fact for question ${asked}.` : "" };
    } else {
      message = { role: "assistant", content: "Yes\nThe article says so [L1]." };
    }
    return Response.json({ choices: [{ message, finish_reason: "stop" }], usage });
  }

  private jev(body: { questions: Record<string, { type: string; criteria?: Record<string, string> }> }): Response {
    const answers: Record<string, unknown> = {};
    for (const [name, q] of Object.entries(body.questions ?? {})) {
      answers[name] =
        q.type === "choice"
          ? { type: "choice", choice: q.criteria && "place" in q.criteria ? "place" : Object.keys(q.criteria ?? {})[0], confidence: 0.9, probabilities: {} }
          : { type: "noul", noul: 0.02 };
    }
    return Response.json({ answers, usage: { input_tokens: 100, output_tokens: 1 } });
  }
}
