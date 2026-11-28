# Factory

A mayor session triages a queue of markdown tickets, and a pool of workers (up to 1 Opus, 2 Sonnet, 2 Haiku at once) claims and implements them. Every agent is long-lived but sleeps when there's nothing for it, so idle time costs nothing. CLI actions wake whoever has new work: submitting a ticket to the inbox, handing one in or blocking it wakes the mayor, and moving one to `ready` wakes a worker of its class. A shell-only watchdog runs the same check every 5 minutes and restarts workers that die or go silent while holding a ticket. A woken agent is a fresh session that reads its own notebook (`workers/<name>/notes.md`) and rewrites it before going back to sleep. Finished work is rebased, tested and fast-forwarded onto `main` one ticket at a time. After merging, the mayor pushes `main` to GitHub, where Actions tests it, deploys it to Cloudflare and smoke-checks it. The mayor waits for each run and files tickets for failures. Workers attach screenshots from their own local dev server (`shot.mjs`, one port per worker in `pool.txt`) to every user-visible change. Nothing spends money.

```sh
factory/factory.sh up              # start the watchdog; the mayor and workers wake when there's work
tmux attach -t factory             # watch; ctrl-b w to pick a session
factory/factory.sh status          # queue, worker health, plan usage, tokens today
factory/factory.sh down            # stop everything
```

## Tickets

`tickets/<state>/NNNN-slug.md`, where the folder is the state:

| state   | meaning                                                                 |
|---------|-------------------------------------------------------------------------|
| draft   | being written (`new` starts here); ignored until moved to inbox          |
| inbox   | submitted by anyone, any format; the mayor rewrites it into a spec       |
| ready   | specified and class-tagged; claimable once `depends_on` are done and its `touches` don't overlap work in progress |
| doing   | claimed by a worker (claim = atomic `mv`, so no double claims)           |
| review  | finished (code on branch `t/NNNN`, if any), waiting for the mayor        |
| blocked | waiting on you: a question in the Thread, or something only you can run  |
| done    | merged to `main`                                                         |

Each ticket has a **Work log**. Whoever works it (worker or mayor) adds a line for each judgment call, change of direction, surprise, deliberate omission or risk as it happens: `- **call** (who, date): ...`. Done tickets are kept, so `grep -rn '^- \*\*call' factory/tickets` lists every judgment call, and `report` counts them per worker.

**Checking in and answering questions:** open any Claude session in this repo and ask. `CLAUDE.md` tells it how to inspect the factory (status, report, tickets, live tmux panes, transcripts) and how to record your answers and requests in tickets, which the mayor reads whenever it wakes. You never need to talk to the mayor. The mayor sends a push notification when something is waiting on you; the notification carries the question itself.

## Pieces

- `factory.sh`: only what can't be a file edit. `claim` (atomic, dependency-aware), `move` (state change, recorded in the history), `merge` (rebase, test, fast-forward), `new` (unique ids), `up`/`down` (sessions + watchdog), `status`, `report`. It resolves the main checkout from any worktree, so everyone shares one `tickets/` folder.
- `prompts/mayor.md`, `prompts/worker.md`: role prompts, appended to each session's system prompt.
- `pool.txt`: worker names, models and dev-server ports.
- `shot.mjs`: headless screenshots through the system Chrome. Saved to `shots/<id>/`, which is gitignored.
- `TEMPLATE.md`: ticket shape.
- `statusline.sh`: the status line for factory sessions (set with `--settings`, so your own status line is untouched). Claude Code passes plan usage (5-hour and 7-day percentages, reset times) only to status lines. This script saves the latest copy to `workers/usage.json` for `status` and `report`.
- `report.py` (`factory.sh report [--since YYYY-MM-DD]`): what each worker and model class delivered. It counts claims, hand-ins, merges (first-try or not), bounces from review, failed merges, escalations, blocks and reclaims, plus the median minutes from claim to review, Work log entries, tokens by worker, model, ticket and day, and plan usage.
- `history/events.jsonl` (gitignored, append-only, never cleaned): every claim, move and merge, plus one `spawned` record per session, with its model, prompt version, and the path to its full transcript. Workers' commits carry `Factory-Ticket` and `Factory-Worker` trailers, so `git log` can be joined back to the history.
- Gitignored runtime state: `tickets/`, `workers/` (merge output, locks), `../.worktrees/` (one worktree per worker plus `merge`).

Workers escalate tickets that are too hard for their class (haiku → sonnet → opus) by editing `class:`. Liveness comes from each session's transcript, which updates with every message. The mayor puts a ticket back in `ready/` when its worker has been inactive for 30+ minutes.
