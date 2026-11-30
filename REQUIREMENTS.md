# Twenty Questions: requirements

Agreed 2026-11-26. The benchmark is the main purpose; the web app is secondary.

## Game rules

- At most 20 turns. Every question and every guess, right or wrong, uses a turn.
- The guesser acts only through two tools: `ask_question` (one yes/no question) and `make_guess`.
- Answers: **Yes / No / Not sure / Invalid question**. Every answer uses a turn.
- The answerer's reply starts with one of the five answers on its own line, then a private reason that cites article lines (`[L14]`). Any other first line is rejected: a correction is added to its conversation and it is asked again (up to 4 tries). The guesser only ever sees the answer.
- Answering rules, and only these: answer the most natural reading; an "or" question is true if any part is; don't say Not sure to dodge a clear answer.
- Both sides see the full game history. The answerer plays one continuous conversation; wrong guesses are mentioned to it.
- Revealing the category to the guesser is optional. The benchmark headline mode reveals it.
- The answerer may read a pinned Wikipedia snapshot through an in-memory bash (just-bash) or answer from its own knowledge. Citations are checked against what its commands actually printed.
- A guess is correct only if it names the subject of the target article: title or Wikipedia redirect match, else Jev (TypeSafe, pinned `jev-1.14.0`) with P(same) ≥ 0.8. The probability is logged.
- Broken games count as a loss for the side that broke them, with the reason recorded. Infrastructure failures (timeouts, provider errors) are retried.

## Targets

- One target = one English Wikipedia article (the source of truth), snapshotted at a pinned revision.
- 6 categories. Anything else is rejected, including breeds and other sub-kinds, brands, organisations, events, abstract ideas, and objects or inventions.
  - animal: a kind of animal, named the way people normally name it (tiger, moth, penguin). Not a breed, subspecies, or a particular individual animal.
  - creative work: a specific named book, film, TV series, painting, sculpture, album, song, play or video game.
  - fictional character: a character from fiction, mythology, folklore or games.
  - food: a dish, food or drink, named the way people normally name it (pizza, kimchi, espresso). Not a brand, product or restaurant.
  - person: a real person, living or dead.
  - place: a country, city, natural landmark, or building or monument.
- 30 benchmark targets: 10 categories × 3 difficulty tiers (by Wikipedia pageviews) × 1. Claude drafts, Milind approves; Jev suggests categories.
- 15 targets published, 15 private (kept outside the public repo; scores shown, targets and transcripts not).

## Benchmark

- Answerer: Claude Opus 5.5. Changing the answerer starts a new leaderboard season with a full rerun.
- Guessers (7): Claude Opus 5.5, Claude Haiku 5.5, GPT-5.6 Sol, GPT-5.6 Luna, Gemini 4 Hydrogen, Gemini 4 Neon, Gemini 3.8 Flash.
- All model calls go through OpenRouter, default effort, versions and providers pinned.
- 2 trials per target → 420 games. Budget: $30 per full run, with a hard spend stop.
- A cost pilot (~10 games) runs first. **The full run waits until costs have been calibrated with Milind.**
- Scoring: win rate and average turns on wins as the headline; combined score `1 − 0.02 · max(turns − 5, 0)` (0 for a loss) to sort by. Also shown per guesser: cost, tokens, time, invalid-question count, wrong-guess count.
- Answer accuracy: Jev grades a random 10% of answers against the article; reported as the answerer error rate.
- Results: one JSON file per game in the repo, aggregated by a script; static leaderboard with replays and collapsible guesser reasoning (when the provider returns it).
- Open source, MIT.

## Web app

- TypeScript, sharing the game engine with the benchmark.
- First version: leaderboard + replays, and a mode where a person answers with Yes / No / Not sure buttons and a model guesses. The person picks something that has a Wikipedia article: Jev classifies the search results and unsupported ones are grayed out and can't be picked; the category is revealed by default (toggle to hide). Jev flags invalid questions (≥ 0.8 sure) before the person sees them, and judges guesses automatically.
- Later: live model vs model, a person guessing against a model answerer.
- Games run in the browser. Players sign in with OpenRouter (OAuth PKCE); their key stays in the browser.
- Free tier on Milind's key through a small relay: Gemini 3.8 Flash, $1/day site-wide, about 5 games per visitor per day.
- People can also clone and run it themselves.
- Design: beautiful, animated, feels like a game, **minimal copy**. Review all product copy for LLM-sounding text before shipping.

## Parked

Turn-synchronous batch runs at half price; extra leaderboard rows per effort level; Jev as an experimental answerer; a hidden-category "hard mode" table.
