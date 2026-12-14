# Twenty Questions

LLMs playing 20 Questions. One model guesses, another answers from a Wikipedia snapshot, and a leaderboard tracks who gets there fastest.

## Game rules

- At most 20 turns. Every question and every guess, right or wrong, uses a turn.
- The guesser acts only through `ask_question` (one yes/no question) and `make_guess`.
- Answers are Yes, No, Not sure or Invalid question. Every answer uses a turn.
- Answer the most natural reading. An "or" question is true if any part is.
- A guess is correct only if it names the subject of the target article: a title or Wikipedia redirect match, or Jev (TypeSafe) gives P(same) ≥ 0.8.
- A target is one English Wikipedia article in one of six categories: animal, creative work, fictional character, food, person, place.

## Setup

```sh
pnpm install
pnpm test
```

For the ticket workflow, see [factory/README.md](factory/README.md).

## Secrets

Never commit keys. `.dev.vars`, `.env*` and `private/` are gitignored.

### Local dev and benchmarks

Both the dev server and `pnpm bench` need:

- `OPENROUTER_API_KEY`: model calls.
- `JEV_API_KEY` (TypeSafe): judging guesses and picking categories.

Give the OpenRouter key you use locally a low spending limit in OpenRouter.

With OpenRouter BYOK (OpenRouter Settings → Integrations), that one key routes to your own OpenAI, Anthropic and Google accounts. To call those providers directly instead (`pnpm bench run --route`, or a direct entry in `FREE_ROUTES`), also set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`. Only the keys the active routes need are required.

The simplest setup is a plain `.dev.vars` in the repo root, which `pnpm dev` reads:

```sh
OPENROUTER_API_KEY=...
JEV_API_KEY=...
```

Or keep the keys in a 1Password Environment and either mount it as `.dev.vars` from the 1Password desktop app, or inject it per command:

```sh
op run --environment "<ENV_ID>" -- pnpm dev
op run --environment "<ENV_ID>" -- pnpm bench run --budget 3 --run pilot
```

### Cloudflare Worker (production)

Required: `OPENROUTER_API_KEY` and `JEV_API_KEY`, passed at deploy time (`pnpm run deploy` → `cf deploy --secrets-file <file>`).

Optional, and left out of `cloudflare.config.ts` so deploys work without them:

- `CF_ACCESS_TEAM`, `CF_ACCESS_AUD`, and optionally `CF_ACCESS_EMAILS`: Cloudflare Access JWT verification for `/api/debug/*` (see [Debug viewer (Cloudflare Access)](#debug-viewer-cloudflare-access)).
- `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`: only if `FREE_ROUTES` sends free-tier models to a provider directly.

Set each one with:

```sh
cf workers secrets update --worker twenty-questions --type secret_text <NAME>
```

### GitHub Actions

`.github/workflows/deploy.yml` (pushes to `main`) and `preview.yml` (`preview/*` branches) need two repository secrets:

- `CLOUDFLARE_API_TOKEN`: an API token scoped to deploying Workers and D1.
- `CLOUDFLARE_ACCOUNT_ID`.

## Benchmark

```sh
pnpm bench snapshot                      # fetch articles, redirects, pageviews for every target
pnpm bench run --budget 3 --run pilot --targets tiger,zheng-he --trials 1
pnpm bench aggregate --run pilot         # leaderboard + public replays into web/public/data
pnpm bench accuracy --run pilot          # Jev grades a sample of the answerer's replies
pnpm bench adversarial --run s3-place --category place --budget 1
pnpm bench repeats                        # dry-run plan: repeat trials where configs split (free)
pnpm bench repeats --play --budget 3      # play that plan
pnpm bench upload --run full-1           # upload private/results/<season>/full-1 into D1 (bench_games) for /debug Bench
```

For a benchmark with independent guesser requests, pass `--fresh-turns` with a new `--run` name. Each move starts with the same rules and the public transcript of questions, answers and guesses. The guesser still calls a tool to play the current move. Prior tool calls, signatures and reasoning stay out of the next prompt. This changes what the guesser remembers, so compare it separately from the default continuous tool loop. Dry-run prices use historical games.

`run` skips games that already have a result, so rerunning after a crash or a budget stop picks up where it left off. It stops starting new games once `--budget` dollars are spent (direct-provider calls count their nominal USD list cost toward `--budget`).

`repeats` finds targets where its arms (`--arms`, `model@effort`) split between a win and a loss in `--run` (default `full-1`), and prints the trial numbers still to play for `--repeats` extra games each, a cost estimate from past games, and warnings if the answerer, rules, articles or prompt code have changed since. It plays nothing unless given `--play --budget N` (also takes `--concurrency` and `--route`); rerunning after a crash or budget stop plays only what's missing. Repeats belong in a separate run (`--into`, default `<run>-repeats`) so they stay off the leaderboard; `--score` compares the arms on the games in that run.

`upload` bulk-loads a run's JSON transcripts (and target tiers) into the D1 `bench_games` table with idempotent `INSERT OR REPLACE` batches via `cf d1 raw`, served behind Cloudflare Access in `/debug` (**Bench** tab, `/debug/bench`, backed by `/api/debug/bench/*`) and never written to `web/public/data/` or exposed on public routes. It reads `private/results/<season>/<run>` and uploads to remote `twenty-questions-games` by default; pass `--local` to target `pnpm dev`'s local D1, `--public` to read `results/` instead of `private/results/`, and `--season` to override the active season (`pnpm bench upload --local --public --season season-1 --run pilot`).

`adversarial` finds hard target candidates for a category without fixing a secret up front: it builds and caches a Wikipedia title pool (`pool`), plays a 20-turn search game where a cheap sorter model (`anthropic/claude-haiku-5.5` by default) keeps the larger half of the pool after each question (`search`), replays the search questions with the real article-reading answerer to verify survivors (`verify`), and screens verified candidates as normal games against other guessers (`screen`). Run all phases together or one phase at a time (`pnpm bench adversarial search ...`); every phase resumes from `private/adversarial/<run>/` (where `candidates.json` and screen transcripts are written) and enforces `--budget`. It never edits `private/targets.json`.

`answerer` benchmarks candidate answerer models on real questions from past games. Everything lives in `private/answerer-eval/<run>/`:

```sh
pnpm bench answerer cluster --run v1 --sources full-1,full-2 --budget 5   # cluster past questions, sample cases.json across 6 buckets
pnpm bench answerer label --run v1 --budget 15                           # 3 judge models label each case; splits go to review.json
pnpm bench answerer label --run v1 --apply-review                        # fold hand-filled review.json answers into gold.json
pnpm bench answerer run --run v1 --models a/x,b/y@low --tier standard --budget 15  # each candidate answers every gold case: results/<slug>.json
pnpm bench answerer report --run v1                                      # scorecard per model, overall and per bucket (free)
```

`run` accepts `model@effort` (`none|low|medium|high|xhigh`) and optional `--tier standard` (to bypass `/flex` queueing); each distinct `(model, effort, tier)` saves its own result file. `report` sorts models by hard flip rate (a plain yes/no case answered the opposite way), then accuracy, then cost, and lists each model's first 10 hard flips. A `-` means the metric had no cases to count.

By default (`BENCH_ROUTES` in `src/bench/config.ts`), `run` sends every model through OpenRouter (`OPENROUTER_API_KEY`). With OpenRouter BYOK, OpenRouter bills your own OpenAI/Anthropic/Google accounts; the benchmark counts the upstream charge (`cost_details.upstream_inference_cost`) plus OpenRouter's fee toward `--budget`. To call a provider directly instead, use `--route`:

```sh
pnpm bench run --budget 3 --route openai=openai,anthropic=anthropic,google=google   # all direct (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY)
pnpm bench run --budget 3 --route anthropic=anthropic                               # one vendor direct
```

Only keys required by the active models and routes are needed; a missing key fails immediately before any game starts.

Public targets live in `benchmark/`. Private targets, their articles and their transcripts live in `private/`, which is gitignored.

## Snapshot evals

`pnpm eval` runs the turn-N regression suite (`evals/snapshots.json` against frozen Wikipedia articles in `evals/articles/*.md`, zero Wikipedia network calls) through `evaluateHumanTurn` and `LlmAnswerer`:

```sh
pnpm eval                                       # defaults to anthropic/claude-opus-5.5
pnpm eval --model google/gemini-4-hydrogen      # test another answerer model
pnpm eval --filter hobbit --no-retry            # run matching cases without 2/3 majority retry
```

Requires `OPENROUTER_API_KEY` and `JEV_API_KEY`. `pnpm test` validates the fixtures and runner logic offline without making live API calls.

## Web app

The site and its API run as one Cloudflare Worker (`cloudflare.config.ts`, deployed with the `cf` CLI) at https://twentyquestions.org. A Durable Object keeps the free-tier caps.

```sh
pnpm dev      # cf dev on http://localhost:5173, reads secrets from .dev.vars
pnpm run deploy   # cf deploy --secrets-file <file with OPENROUTER_API_KEY and JEV_API_KEY>
```

Keys: see [Secrets](#secrets).

Games run on the server on the site's keys, auto-routed across per-model daily budgets via `FREE_ROUTES` (`src/engine/models.ts`, defaulting to OpenRouter for everything).

Locally, you can run against a fake upstream (it fakes the models and Jev, so it costs nothing):

```sh
pnpm exec tsx test/fake-upstream-server.ts 5399
TQ_DEV_UPSTREAM=http://localhost:5399 pnpm dev
curl -X POST 'localhost:5399/control?down=4'   # simulate a model outage; see the file for more
```

### Browser QA and screenshots

Headless, for unattended runs: start `pnpm dev` (real games via `.dev.vars`, or the fake upstream above for free, repeatable ones), then

```sh
node factory/scripts/shot.mjs http://localhost:5173/ out/home.png [--mobile] [--click <sel>] [--type <sel>=<text>] [--wait <ms>]
```

Viewports: `--viewport <preset|WxH>`, or `--matrix [preset,...]` to write one `<preset>.png` per viewport into the output directory (default set: desktop, iphone, duo-outer, duo-inner). `--mobile` is an alias for `--viewport iphone`. Shots are full page; add `--clip` for viewport-only shots that show what fits above the fold. Presets (real browser-chrome sizes): `narrow-android` 360×732, `duo-outer` 382×580 (iPhone Duo outer, short), `duo-outer-land` 594×368, `iphone` 402×681, `duo-inner` 669×867 (just above the 640px breakpoint), `tablet` 768×1024, `desktop` 1280×720.

UI changes get checked at desktop, a short mobile viewport (`duo-outer` or `iphone`, with `--clip`) and `duo-inner` or `tablet` when a layout has a 640px breakpoint. Headless Chromium does not emulate iOS Safari's translucent floating URL bar (`svh` vs `lvh` bleed), so treat short-viewport results as close, not exact.

It drives the system Chrome headlessly through `playwright-core`, so there's nothing to set up. Steps run in order before the shot and page errors are printed. For longer flows, such as a whole game, import `open` from the script in your own.

Live, in your own Chrome (a DevTools-based browser agent):

- Once: turn on remote debugging at `chrome://inspect/#remote-debugging`. It survives restarts and writes `DevToolsActivePort`.
- macOS: if the agent gets `EPERM` reading `DevToolsActivePort` under `~/Library/Application Support/Google/Chrome/`, give the host app Full Disk Access in System Settings → Privacy & Security.
- Run `pnpm dev` and have the agent play a real game on http://localhost:5173/, taking shots of Home, mid-game, the composer while a turn is in flight, the end card and the post-game notes.

### Staging previews

Any branch pushed to `preview/<name>` deploys to a temporary Cloudflare Worker Preview URL via GitHub Actions (`.github/workflows/preview.yml`) without touching production (`https://twentyquestions.org`). Deleting the `preview/<name>` branch deletes the preview.

```sh
git push -f origin HEAD:refs/heads/preview/<name>   # stage current HEAD
git push origin --delete preview/<name>             # tear down preview
```

Previews get isolated Durable Objects (via `ctx.exports`) and a separate D1 database (`twenty-questions-games-preview`) so staged games never touch production data. One-time Cloudflare setup: create `twenty-questions-games-preview` (`cf d1 create twenty-questions-games-preview`; `.github/workflows/preview.yml` looks up its ID by name at deploy time) and set the preview secrets (`OPENROUTER_API_KEY`, `JEV_API_KEY`) in **Previews Base** on the `twenty-questions` Worker.

### Game data

Every finished game (won, lost, forfeit or error) is saved as one row in the `games` table of the D1 database `twenty-questions-games` (binding `DB`). The row has the target, the models, the outcome and cost, the deployed git sha (`app_version`), and the whole `GameResult` as `result_json`. Nothing that identifies the player is stored. The schema is `migrations/0001_games.sql`. Each game's full model transcripts (the guesser's messages, the answerer's per turn) go in a separate `transcripts` table (`migrations/0002_transcripts.sql`), served read-only at `/api/debug/games?q=`, `/api/debug/things`, `/api/debug/feedback` and `/api/debug/games/<id>` behind [Cloudflare Access](#debug-viewer-cloudflare-access). The first deploy creates the database and the Worker applies the schema itself, so there's no manual step.

```sh
cf d1 list --name twenty-questions-games --fields uuid           # the database id
cf d1 query <id> --sql "SELECT outcome, count(*) FROM games GROUP BY outcome"
cf d1 query <id> --sql "SELECT * FROM games" > games.json         # everything, as JSON
```

Locally, `cf dev` keeps its own copy: `curl -X POST localhost:5173/cdn-cgi/local/explorer/api/d1/database/DB-twenty-questions/raw -H 'Content-Type: application/json' -d '{"sql":"SELECT * FROM games"}'`.

### Debug viewer (Cloudflare Access)

`/debug` and `/api/debug/*` are gated by Cloudflare Access JWT verification (`src/auth/access.ts`). Every request to `/api/debug/*` must carry a valid `Cf-Access-Jwt-Assertion` JWT signed by your Zero Trust team's JWKS (`/cdn-cgi/access/certs`) for the configured Audience (`AUD`). Until `CF_ACCESS_TEAM` and `CF_ACCESS_AUD` are set, `/api/debug/*` fails closed (`403`) to everyone.

One-time setup in Cloudflare Zero Trust:

1. Open **Zero Trust → Access → Applications → Add an application → Self-hosted**.
2. Create **one** application with two public hostnames covering both `twentyquestions.org/debug*` and `twentyquestions.org/api/debug/*` (so both share a single AUD tag). Attach one Allow policy for your email only (no Service Auth or Bypass rules) and pick a short session duration (the Worker honours tokens until `exp`).
3. Copy your team slug (`<team>` from `https://<team>.cloudflareaccess.com`) and the application's **Application Audience (AUD) Tag**.
4. Set the Worker secrets on `twenty-questions` (leave them unset in **Previews Base** so preview URLs stay closed at `403`; the old `DEBUG_OWNERS` secret can be deleted):

```sh
cf workers secrets update --worker twenty-questions --type secret_text CF_ACCESS_TEAM
cf workers secrets update --worker twenty-questions --type secret_text CF_ACCESS_AUD
# Recommended defense-in-depth email allowlist (comma-separated, case-insensitive):
cf workers secrets update --worker twenty-questions --type secret_text CF_ACCESS_EMAILS
```

Verify after setup:

```sh
curl -i https://twentyquestions.org/api/debug/things                              # 302 to Access login
curl -i -H 'Cf-Access-Authenticated-User-Email: you@example.com' \
  https://twentyquestions.org/api/debug/things                                    # 302 (or 403 at Worker)
curl -i --path-as-is https://twentyquestions.org/api/x/../debug/things            # 302 to Access login (or 400 at Worker)
```

Locally, `/debug` is open without Access only when running `cf dev` against a local fake upstream (`TQ_DEV_UPSTREAM=http://localhost:<port> pnpm dev`) with no `CF_ACCESS_*` variables set.

## License

MIT
