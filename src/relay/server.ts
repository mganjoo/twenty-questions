import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { TypeSafeJev } from "../engine/jev";
import { JevJudge, checkQuestion, classifyCategory, classifyMany } from "../engine/judge";
import { Caps, sanitizeFreeRequest } from "./caps";

const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY;
const JEV_KEY = process.env.JEV_API_KEY;
if (!OPENROUTER_KEY || !JEV_KEY) throw new Error("OPENROUTER_API_KEY and JEV_API_KEY must be set");

const caps = new Caps();
const jev = new TypeSafeJev(JEV_KEY);
const port = Number(process.env.PORT ?? 8787);

const visitorOf = (req: IncomingMessage) =>
  String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim() || req.socket.remoteAddress || "unknown";

async function readBody(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 300_000) throw new Error("too large");
  }
  return raw ? JSON.parse(raw) : {};
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const visitor = visitorOf(req);
  const url = new URL(req.url ?? "/", "http://relay");

  if (req.method === "GET" && url.pathname === "/api/free/status") return send(res, 200, caps.status(visitor));

  if (req.method !== "POST") return send(res, 405, { error: "method" });
  const body = await readBody(req);

  if (url.pathname === "/api/free/start") {
    const r = caps.startGame(visitor);
    return send(res, "error" in r ? 429 : 200, r);
  }

  if (url.pathname === "/api/free/chat/completions") {
    const token = String(req.headers["x-game-token"] ?? "");
    const clean = sanitizeFreeRequest(body);
    if (!clean.ok) return send(res, 400, { error: clean.error });
    if (!caps.useCall(token)) return send(res, 429, { error: "limit" });
    const upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${OPENROUTER_KEY}`, "Content-Type": "application/json", "X-Title": "Twenty Questions" },
      body: JSON.stringify(clean.body),
    });
    const text = await upstream.text();
    try {
      caps.addCost(JSON.parse(text).usage?.cost ?? 0);
    } catch {}
    res.writeHead(upstream.status, { "Content-Type": "application/json" });
    return res.end(text);
  }

  if (["/api/classify", "/api/judge", "/api/validate", "/api/classify-hits"].includes(url.pathname)) {
    if (!caps.useJudge(visitor)) return send(res, 429, { error: "limit" });
    if (url.pathname === "/api/validate") {
      const { invalid, pInvalid } = await checkQuestion(jev, String(body.question ?? "").slice(0, 500));
      return send(res, 200, { invalid, pInvalid });
    }
    if (url.pathname === "/api/classify-hits") {
      const hits = (Array.isArray(body.hits) ? body.hits : []).slice(0, 8).map((h: any) => ({
        title: String(h?.title ?? "").slice(0, 200),
        description: String(h?.description ?? "").slice(0, 300),
      }));
      return send(res, 200, { categories: await classifyMany(jev, hits) });
    }
    const title = String(body.title ?? "").slice(0, 300);
    const summary = String(body.summary ?? "").slice(0, 4000);
    if (url.pathname === "/api/classify") {
      const { category, confidence } = await classifyCategory(jev, title, summary);
      return send(res, 200, { category, confidence });
    }
    const redirects = Array.isArray(body.redirects) ? body.redirects.slice(0, 500).map(String) : [];
    const judge = new JevJudge(jev, { title, redirects, category: "real people" }, summary);
    return send(res, 200, await judge.judge(String(body.guess ?? "").slice(0, 300)));
  }

  send(res, 404, { error: "not_found" });
}

createServer((req, res) => {
  handle(req, res).catch((e) => send(res, 500, { error: (e as Error).message }));
}).listen(port, () => console.log(`relay on :${port}`));
