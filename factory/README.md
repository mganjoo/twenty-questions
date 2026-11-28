# Factory

A mayor session triages a queue of markdown tickets, and a pool of worker sessions (1 Opus, 2 Sonnet, 2 Haiku) claims and implements them. Finished work is rebased, tested and fast-forwarded onto `main` one ticket at a time. After every cycle that merges something, the mayor pushes `main` to GitHub, where Actions tests it, deploys it to Cloudflare and smoke-checks it. The mayor watches those runs and files tickets for failures. Workers attach screenshots from their own local dev server (`shot.mjs`, one port per worker in `pool.txt`) to every user-visible change. Nothing spends money.

```sh
factory/factory.sh up              # start mayor + pool + watchdog (restarts anything that dies)
tmux attach -t factory             # watch; ctrl-b w to pick a session
factory/factory.sh status          # queue, worker health, today's spend, plan usage
factory/factory.sh down            # stop everything
```

## Tickets

`tickets/<state>/NNNN-slug.md`, where the folder is the state:

| state   | meaning                                                                 |
|---------|-------------------------------------------------------------------------|
| inbox   | filed by anyone, any format; the mayor rewrites it into a spec           |
| ready   | specified and class-tagged; claimable once its `depends_on` are done     |
| doing   | claimed by a worker (claim = atomic `mv`, so no double claims)           |
| review  | finished (code on branch `t/NNNN`, if any), waiting for the mayor        |
| blocked | waiting on you: a question in the Thread, or something only you can run  |
| done    | merged to `main`                                                         |

Each ticket has a **Work log**. Whoever works it (worker or mayor) adds a line for each judgment call, change of direction, surprise, deliberate omission or risk as it happens: `- **call** (who, date): ...`. Done tickets are kept, so `grep -rn '^- \*\*call' factory/tickets` lists every judgment call, and `report` counts them per worker.

**Answering questions:** the mayor sends a push notification containing the question. Reply to the mayor in chat: it runs with Remote Control, so it appears in the Claude app and on claude.ai as "twenty-questions mayor" (or attach to its tmux window). It records your answer on the ticket and unblocks it. You can also tell any Claude session in this repo, and it will do the same.

## Pieces

- `factory.sh`: only what can't be a file edit. `claim` (atomic, dependency-aware), `move` (state change, recorded in the history), `merge` (rebase, test, fast-forward), `new` (unique ids), `up`/`down` (sessions + watchdog), `status`, `report`. It resolves the main checkout from any worktree, so everyone shares one `tickets/` folder.
- `prompts/mayor.md`, `prompts/worker.md`: role prompts, appended to each session's system prompt.
- `pool.txt`: worker names, models and dev-server ports.
- `shot.mjs`: headless screenshots through the system Chrome. Saved to `shots/<id>/`, which is gitignored.
- `TEMPLATE.md`: ticket shape.
- `statusline.sh`: the status line for factory sessions (set with `--settings`, so your own status line is untouched). Claude Code passes plan usage (5-hour and 7-day percentages, reset times) only to status lines. This script saves the latest copy to `workers/usage.json` for `status` and `report`.
- `report.py` (`factory.sh report [--since YYYY-MM-DD]`): what each worker and model class delivered. It counts claims, hand-ins, merges (first-try or not), bounces from review, failed merges, escalations, blocks and reclaims, plus the median minutes from claim to review, Work log entries, and tokens and cost by worker, model, ticket and day. Cost is at API list prices: on a Claude plan it's a yardstick, and the plan-usage percentages are what limit you.
- `history/events.jsonl` (gitignored, append-only, never cleaned): every claim, move and merge, plus one `spawned` record per session, with its model, prompt version, and the path to its full transcript. Workers' commits carry `Factory-Ticket` and `Factory-Worker` trailers, so `git log` can be joined back to the history.
- Gitignored runtime state: `tickets/`, `workers/` (merge output, locks), `../.worktrees/` (one worktree per worker plus `merge`).

Workers escalate tickets that are too hard for their class (haiku → sonnet → opus) by editing `class:`. Liveness comes from each session's transcript, which updates with every message. The mayor puts a ticket back in `ready/` when its worker has been inactive for 30+ minutes.
