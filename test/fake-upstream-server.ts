// Serves FakeUpstream for local dev:
//   pnpm exec tsx test/fake-upstream-server.ts 5399
//   TQ_DEV_UPSTREAM=http://localhost:5399 pnpm dev
// Then "Connect OpenRouter" signs in at once with a fake key. To change what
// happens next:
//   POST /control?status=invalid|out_of_credit|ok   every issued key starts failing (or works again)
//   POST /control?next=no_limit|no_expiry|ok        terms of the next sign-in's key
//   POST /control?questions=<n>                     questions before the guesser guesses
//   POST /control?delay=<ms>                        slow each chat reply down, to watch a game play
//   POST /control?down=<n>                          chat calls answer 503 from the nth one after this on; 0 brings them back
//   POST /control?jev=down|up                       Jev answers 500, so a guess ends the game in an error
//   POST /control?broke=<model>[,<model>]           OpenRouter calls for these models answer 402 (empty = none)
import { createServer } from "node:http";
import { FakeUpstream, type KeyStatus } from "./fake-upstream";

const port = Number(process.argv[2] ?? 5399);
const fake = new FakeUpstream();
let delay = 0;
// Chat calls until the outage starts, or null when there's none.
let downIn: number | null = null;
let jevDown = false;
let broke = new Set<string>();

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${port}`);
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (url.pathname === "/control") {
    const status = url.searchParams.get("status");
    if (status) fake.setStatus(status as KeyStatus);
    const next = url.searchParams.get("next");
    if (next) fake.next = next === "no_limit" ? { limit: null } : next === "no_expiry" ? { expiresAt: null } : {};
    const q = url.searchParams.get("questions");
    if (q) fake.questions = Number(q);
    const d = url.searchParams.get("delay");
    if (d) delay = Number(d);
    const down = url.searchParams.get("down");
    if (down) downIn = Number(down) > 0 ? Number(down) - 1 : null;
    const jev = url.searchParams.get("jev");
    if (jev) jevDown = jev === "down";
    const b = url.searchParams.get("broke");
    if (b !== null) broke = new Set(b.split(",").filter(Boolean));
    res.end("ok\n");
    return;
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  const isModelCall =
    pathname.endsWith("/chat/completions") ||
    pathname.endsWith("/openai/responses") ||
    pathname.endsWith("/anthropic/messages") ||
    pathname.endsWith(":generateContent");
  if (delay && isModelCall) await new Promise((r) => setTimeout(r, delay));
  if (downIn !== null && isModelCall && downIn-- <= 0) {
    downIn = 0;
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("overloaded\n");
    return;
  }
  if (broke.size && pathname.endsWith("/chat/completions")) {
    let model = "";
    try {
      model = String(JSON.parse(Buffer.concat(chunks).toString()).model ?? "");
    } catch {}
    if (broke.has(model)) {
      res.writeHead(402, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 402, message: "Insufficient credits" } }));
      return;
    }
  }
  if (jevDown && url.pathname.startsWith("/jev")) {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("jev is down\n");
    return;
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const r = await fake.handle(
    new Request(url, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks) }),
  );
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, () => console.log(`fake upstream on http://localhost:${port}`));
