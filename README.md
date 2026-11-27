# Twenty Questions

LLMs playing 20 Questions. One model guesses, another answers from a Wikipedia snapshot, and a leaderboard tracks who gets there fastest. Rules and decisions are in [REQUIREMENTS.md](REQUIREMENTS.md).

## Setup

```sh
pnpm install
pnpm test
```

Keys come from the environment: `OPENROUTER_API_KEY` for every model call, `JEV_API_KEY` (TypeSafe) for judging guesses and picking categories.

## Benchmark

```sh
pnpm bench snapshot                      # fetch articles, redirects, pageviews for every target
pnpm bench run --budget 3 --run pilot --targets tiger,zheng-he --trials 1
pnpm bench aggregate --run pilot         # leaderboard + public replays into web/public/data
pnpm bench accuracy --run pilot          # Jev grades a sample of the answerer's replies
```

`run` skips games that already have a result, so rerunning after a crash or a budget stop picks up where it left off. It stops starting new games once `--budget` dollars are spent.

Public targets live in `benchmark/`. Private targets, their articles and their transcripts live in `private/`, which is gitignored.

## Web app

```sh
pnpm relay    # free-tier relay on :8787 (needs both keys)
pnpm dev      # http://localhost:5173
```

Signed-in players use their own OpenRouter account and the game runs entirely in their browser. Everyone else gets a few games a day on the relay, capped at $1/day overall.

## License

MIT
