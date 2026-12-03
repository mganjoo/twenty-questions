# Factory

A mayor session triages a queue of markdown tickets, and a pool of Claude and Antigravity (`agy`) workers claims and implements them (`opus-neon` on Gemini 4 Neon High is the primary `opus`-class worker, alongside Claude `opus`, `sonnet`, and `haiku` workers in `pool.txt`). Every agent is long-lived but sleeps when there's nothing for it, so idle time costs nothing. CLI actions wake whoever has new work: submitting a ticket to the inbox, handing one in or blocking it wakes the mayor, and moving one to `ready` wakes the first sleeping worker of its class in `pool.txt`. A shell-only watchdog runs the same check every 5 minutes and restarts workers that die or go silent while holding a ticket. A woken agent is a fresh session that reads its own notebook (`state/workers/<name>/notes.md`) and rewrites it before going back to sleep. Finished work is rebased, tested and fast-forwarded onto `main` one ticket at a time. After merging, the mayor pushes `main` to GitHub, where Actions tests it, deploys it to Cloudflare and smoke-checks it. The mayor waits for each run and files tickets for failures. Workers attach screenshots from their own local dev server (`scripts/shot.mjs`, one port per worker in `pool.txt`) to every user-visible change. Nothing spends money.

```sh
factory/factory.sh up              # start the watchdog; the mayor and workers wake when there's work
tmux attach -t factory             # watch; ctrl-b w to pick a session
factory/factory.sh status          # queue, worker health, plan usage, tokens today
factory/factory.sh down            # stop everything
```

## Tickets

`state/tickets/<state>/NNNN-slug.md`, where the folder is the state:

| state   | meaning                                                                 |
|---------|-------------------------------------------------------------------------|
| draft   | being written (`new` starts here); ignored until moved to inbox          |
| inbox   | submitted by anyone, any format; the mayor rewrites it into a spec       |
| ready   | specified and class-tagged; claimable once `depends_on` are done and its `touches` don't overlap work in progress |
| doing   | claimed by a worker (claim = atomic `mv`, so no double claims)           |
| review  | finished (code on branch `t/NNNN`, if any), waiting for the mayor        |
| blocked | waiting on you: a question in the Thread, or something only you can run  |
| done    | merged to `main`                                                         |

Each ticket has a **Work log**. Whoever works it (worker or mayor) adds a line for each judgment call, change of direction, surprise, deliberate omission or risk as it happens: `- **call** (who, date): ...`. Done tickets are kept, so `grep -rn '^- \*\*call' factory/state/tickets` lists every judgment call, and `report` counts them per worker.

**Checking in and answering questions:** open any Antigravity or Claude session in this repo and ask. `AGENTS.md` (symlinked as `CLAUDE.md`) and the skills in `.agents/skills/` (symlinked as `.claude/skills`) tell it how to inspect the factory (status, report, tickets, live tmux panes, transcripts) and how to record your answers and requests in tickets, which the mayor reads whenever it wakes. You never need to talk to the mayor. The mayor sends a push notification when something is waiting on you; the notification carries the question itself.

## Layout

- `factory.sh`: only what can't be a file edit. `claim` (atomic, dependency-aware), `move` (state change, recorded in the history), `merge` (rebase, test, fast-forward), `new` (unique ids), `up`/`down` (sessions + watchdog), `status`, `report`. It resolves the main checkout from any worktree, so everyone shares one `state/` folder.
- `pool.txt`: worker names, ticket classes, runners (`agy` or `claude`), models, and dev-server ports. Listed in wake-priority order per class (`opus-neon` wakes first for `opus`).
- `prompts/`: `mayor.md`, `worker.md` (role prompts rendered into `state/workers/<name>/prompt.md` on wake), and `ticket.md` (ticket template).
- `scripts/shot.mjs`: headless screenshots through the system Chrome. Saved to `state/shots/<id>/`.
- `scripts/statusline.sh`: status line for Claude factory sessions (set with `--settings`, so your own status line is untouched). Saves plan usage (`rate_limits`) to `state/workers/usage.json` for `status` and `report`.
- `scripts/report.py` (`factory.sh report [--since YYYY-MM-DD]`): what each worker and model delivered—claims, hand-ins, merges (first-try or not), bounces, failed merges, escalations, blocks, reclaims, median claim-to-review minutes, Work log entries, tokens from Claude and Antigravity transcripts, and Claude plan usage.
- `state/` (gitignored in this repo; optionally backed by a separate private git repo cloned at `factory/state`):
  - Tracked in the state repo: `state/tickets/` (queue folders `draft/` .. `done/`), `state/workers/*/notes.md`, and `state/history/events.jsonl` (append-only lifecycle log; commits carry `Factory-Ticket` and `Factory-Worker` trailers). `factory.sh` snapshots changes locally on `claim`/`move`/`merge` and pushes on `merge` and every watchdog pass.
  - Ignored inside `state/.gitignore`: `state/shots/` (verification PNGs), `state/workers/usage.json`, rendered `prompt.md`, `agy` session logs (`sessions/*.log`), `merge-<id>.out`, and locks.
- `../.worktrees/` (gitignored): one git worktree per worker plus `merge`.

Workers escalate tickets that are too hard for their class (haiku → sonnet → opus) by editing `class:`. Liveness comes from each session's transcript (`claude` JSONL or `agy` `brain/<id>/.system_generated/logs/transcript.jsonl`), which updates with every message. The watchdog restarts sessions holding work after 30+ minutes of silence.

## Dev keys for workers

Workers play a few real games on their own dev servers, so each worktree needs a `.dev.vars`. This is optional: without it, workers can still use the fake upstream.

On every wake, `factory.sh` runs `~/.config/twenty-questions/dev-vars.sh` (or the command in `FACTORY_DEV_VARS_CMD`) and writes whatever `KEY=VALUE` lines it prints to the worktree's `.dev.vars`, atomically and with mode `0600`. A missing hook is skipped; a failing or non-executable one is logged as `dev_keys_failed`.

An example that reads a dev-only 1Password Environment with a Service Account token:

```sh
#!/bin/sh
# ~/.config/twenty-questions/dev-vars.sh
OP_SERVICE_ACCOUNT_TOKEN=$(cat ~/.config/1password/service-account-token) || exit 1
export OP_SERVICE_ACCOUNT_TOKEN
exec op run --no-masking --environment "<ENV_ID>" -- \
  sh -c 'printf "OPENROUTER_API_KEY=%s\nJEV_API_KEY=%s\n" "$OPENROUTER_API_KEY" "$JEV_API_KEY"'
```

```sh
chmod 700 ~/.config/twenty-questions/dev-vars.sh
chmod 600 ~/.config/1password/service-account-token
```

- Keep the hook outside `factory/` (and outside the repo) so workers can't edit it.
- Give the Service Account access to that one Environment only, and put only low-limit dev keys in it (`OPENROUTER_API_KEY` with a small spending limit, `JEV_API_KEY`). Never production or uncapped keys.
