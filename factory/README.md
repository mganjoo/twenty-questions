# Factory

A mayor session triages a queue of markdown tickets, and a pool of worker sessions (1 Opus, 2 Sonnet, 2 Haiku) claims and implements them. Finished work is rebased, tested and fast-forwarded onto `main` one ticket at a time. After every cycle that merges something, the mayor pushes `main` to GitHub, where Actions tests it, deploys it to Cloudflare and smoke-checks it. The mayor watches those runs and files tickets for failures. Workers attach screenshots from their own local dev server (`shot.mjs`, one port per worker in `pool.txt`) to every user-visible change. Nothing spends money.

```sh
factory/factory.sh up              # start mayor + pool + watchdog (restarts anything that dies)
tmux attach -t factory             # watch; ctrl-b w to pick a session
factory/factory.sh status          # queue + worker health
factory/factory.sh new "<title>"   # file a ticket (or drop any .md into tickets/inbox/)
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

Each ticket has a **Work log**. Whoever works it (worker or mayor) records judgment calls, changes of direction, surprises, deliberate omissions and risks as they happen, with `factory.sh wlog <id> <kind> "..."`. Entries also go to the history, so `factory.sh calls` lists every judgment call across tickets and `report` counts them per worker.

**Answering questions:** the mayor sends a push notification containing the question. Reply to the mayor in chat: it runs with Remote Control, so it appears in the Claude app and on claude.ai as "twenty-questions mayor" (or attach to its tmux window). It records your answer on the ticket and unblocks it. You can also tell any Claude session in this repo, and it will do the same.

## Pieces

- `factory.sh`: the CLI. It resolves the main checkout from any worktree, so everyone shares one `tickets/` folder.
- `prompts/mayor.md`, `prompts/worker.md`: role prompts, appended to each session's system prompt.
- `pool.txt`: worker names, models and dev-server ports.
- `shot.mjs`: headless screenshots through the system Chrome. Saved to `shots/<id>/`, which is gitignored.
- `TEMPLATE.md`: ticket shape.
- `report.py` (`factory.sh report [--since YYYY-MM-DD]`): what each worker and model class delivered. It counts claims, hand-ins, merges (first-try or not), bounces from review, failed merges, escalations, blocks and reclaims, and the median minutes from claim to review.
- `history/events.jsonl` (gitignored, append-only, never cleaned): every claim, move, escalation, merge and push, plus one `spawned` record per worker session, with its model, prompt version, and the path to its full transcript. Workers' commits carry `Factory-Ticket` and `Factory-Worker` trailers, so `git log` can be joined back to the history.
- Gitignored runtime state: `tickets/`, `workers/` (heartbeats), `log.md` (event journal), `../.worktrees/` (one worktree per worker plus `merge`).

Workers escalate tickets that are too hard for their class (haiku → sonnet → opus). The mayor puts claims back in `ready/` when a worker's heartbeat is more than 30 minutes old.
