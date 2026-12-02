---
name: factory-status
description: Answer questions about the software factory's progress, using only read-only inspection. Use when the user asks how the factory is going, what is blocked, what a worker (such as haiku-pip) or the mayor is doing, how much plan usage has been burned, how a ticket went, or how a session's history looks.
---

# Check on the factory

Find out yourself; don't send the user to the mayor. Look; don't touch. Don't edit or move tickets in `doing/` or `review/` while you look. Answer from what you find.

Paths below are relative to the main checkout, `factory/` at the repo root.

- **Overall state.** Start with `factory/factory.sh status`. It shows tickets by state, who is on what, when each session was last active (STALE if 30+ minutes while holding a ticket), plan usage (5-hour and 7-day, with reset times), and tokens today.
- **Trends and effectiveness.** Run `factory/factory.sh report`. It covers merges, bounces, escalations and claim-to-review time per worker and model, Work log counts, and tokens by worker, model, ticket and day.
- **What happened on a ticket.** Read its file in `factory/state/tickets/<state>/`: Spec, Work log, Thread. The code is on branch `t/<id>` (`git log main..t/<id>`, `git diff main...t/<id>`). Screenshots are in `factory/state/shots/<id>/`. Failed merge output is in `factory/state/workers/merge-<id>.out`.
- **What a session is doing right now.** Run `tmux capture-pane -p -t factory:<name> -S -100`. Names are `mayor`, `watchdog`, and those listed in `factory/pool.txt`. This is read-only; never `send-keys` into factory windows. The mayor and workers sleep (no window) when there's nothing for them and wake automatically on new work. Each keeps a notebook of lessons at `factory/state/workers/<name>/notes.md`.
- **A session's full history.** Check the latest `"event": "spawned"` line for that name in `factory/state/history/events.jsonl`. Claude sessions record `transcript` directly; Antigravity (`agy`) sessions record `log`, whose `Created conversation <id>` line points to `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`. Both are JSONL, so search rather than reading whole.
- **Deploys.** Run `gh run list --branch main --limit 5`.
