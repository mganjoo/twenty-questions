import type { JevClient } from "../engine/jev";
import { classifyCategory, classifyMany } from "../engine/judge";
import { fetchArticle, fetchRedirects } from "../engine/wiki";
import type { GameConfig } from "../server/runner";
import { FREE_PAIR, isFreePair, isModel } from "../engine/models";

type Awaitable<T> = T | Promise<T>;

export interface CapsApi {
  status(visitor: string): Awaitable<{ available: boolean; gamesLeft: number }>;
  claimGame(visitor: string): Awaitable<{ ok: true } | { error: string }>;
  useJudge(visitor: string): Awaitable<boolean>;
}

export interface GamesApi {
  start(config: GameConfig): Promise<void>;
  events(id: string, req: Request): Promise<Response>;
}

export interface RelayDeps {
  caps: CapsApi;
  games: GamesApi;
  jev: JevClient;
  fetch?: typeof fetch;
}

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

const gameError = (status: number, error: string, message: string) => json(status, { error, message });

const CAPS_MESSAGES: Record<string, string> = {
  visitor_limit: "No free games left today.",
  daily_budget: "Free games are done for today.",
};

const GAME_EVENTS = /^\/api\/games\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/events$/;

async function startGame(body: any, visitor: string, d: RelayDeps): Promise<Response> {
  const title = String(body.title ?? "").trim().slice(0, 300);
  if (!title) return gameError(400, "bad_title", "Pick something first.");
  const guesser = body.guesser ?? FREE_PAIR.guesser;
  const answerer = body.answerer ?? FREE_PAIR.answerer;
  if (!isModel(guesser) || !isModel(answerer)) return gameError(400, "bad_model", "Pick a model from the list.");
  // Only the free pair runs on the site's key until players can bring their own (0008).
  if (!isFreePair({ guesser, answerer })) return gameError(402, "needs_key", "Connect OpenRouter to play.");
  const status = await d.caps.status(visitor);
  if (!status.available) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
  if (status.gamesLeft <= 0) return gameError(429, "visitor_limit", CAPS_MESSAGES.visitor_limit!);
  if (!(await d.caps.useJudge(visitor))) return gameError(429, "limit", "Too many tries today.");

  let article;
  try {
    article = await fetchArticle(title, d.fetch);
  } catch (e) {
    if (/^no Wikipedia article/.test((e as Error).message)) return gameError(404, "no_article", "Wikipedia has no article by that name.");
    return gameError(502, "wikipedia", "Couldn't reach Wikipedia. Try again.");
  }
  const [{ category }, redirects] = await Promise.all([
    classifyCategory(d.jev, article.title, article.summary),
    fetchRedirects(article.title, d.fetch).catch(() => []),
  ]);
  if (!category) return gameError(422, "unsupported", "That one can't be played.");

  const claim = await d.caps.claimGame(visitor);
  if ("error" in claim) return gameError(429, claim.error, CAPS_MESSAGES[claim.error] ?? "No free games right now.");
  const id = crypto.randomUUID();
  await d.games.start({
    id,
    title: article.title,
    revid: article.revid,
    category,
    redirects,
    article: article.markdown,
    revealCategory: body.reveal === true,
    guesser,
    answerer,
    payer: { kind: "free", visitor },
  });
  return json(200, { id });
}

const JEV_ROUTES = new Set(["/api/classify", "/api/classify-hits"]);

export async function handleApi(req: Request, visitor: string, d: RelayDeps): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (req.method === "GET" && path === "/api/free/status") return json(200, await d.caps.status(visitor));
  const events = req.method === "GET" && path.match(GAME_EVENTS);
  if (events) return d.games.events(events[1]!, req);
  if (req.method !== "POST") return json(405, { error: "method" });

  const raw = await req.text();
  if (raw.length > 300_000) return json(413, { error: "too_large" });
  let body: any = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return json(400, { error: "bad_json" });
  }

  if (path === "/api/games") return startGame(body, visitor, d);

  if (JEV_ROUTES.has(path)) {
    if (!(await d.caps.useJudge(visitor))) return json(429, { error: "limit" });
    if (path === "/api/classify-hits") {
      const hits = (Array.isArray(body.hits) ? body.hits : []).slice(0, 8).map((h: any) => ({
        title: String(h?.title ?? "").slice(0, 200),
        description: String(h?.description ?? "").slice(0, 300),
      }));
      return json(200, { categories: await classifyMany(d.jev, hits) });
    }
    const title = String(body.title ?? "").slice(0, 300);
    const summary = String(body.summary ?? "").slice(0, 4000);
    const { category, confidence } = await classifyCategory(d.jev, title, summary);
    return json(200, { category, confidence });
  }

  return json(404, { error: "not_found" });
}
