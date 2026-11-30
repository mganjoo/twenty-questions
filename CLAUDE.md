# Twenty Questions

Rules and settled decisions: `REQUIREMENTS.md`. Don't re-open them. Setup and commands: `README.md`.

## Getting context

When a task needs project context you don't have yet (a new session about to discuss, specify, review or change something), get it quickly. That's about ten tool calls, in parallel where possible, skipping what you already know:

1. Read `README.md` (what it is) and `REQUIREMENTS.md` (what's settled).
2. Run `git log --oneline -20` to see what's actively changing.
3. Read `package.json` scripts and list `src/`, `web/src/` and `test/`, without reading files yet.
4. Run `factory/factory.sh status` and skim open and recently done ticket titles, so you don't propose what's already queued or done.
5. Find and read only the code (and its tests) for the topic at hand.

Stop when you can explain what the product is, how the parts fit, what's settled, what's in flight, and where the relevant code lives. Don't recap all of it to the user unless they ask.

## Work tracking: the factory

Work in this repo goes through a ticket queue (`factory/README.md`). A mayor session triages it and a pool of worker sessions implements it. If you're a factory worker or the mayor, your role prompt has the details; the rest of this section is for everyone else.

**Filing a ticket** (anyone: you, the user, another session):

```sh
FACTORY_ACTOR=<your-name> factory/factory.sh new "<imperative title>"   # creates it in draft/, prints the path
```

Then write the body into that file: what's wrong or wanted, where in the code, and how you'd know it's done. A few sentences is enough. When it's written, submit it with `factory/factory.sh move <id> inbox`, which wakes the mayor; drafts are never picked up. The mayor turns it into a full spec and picks the worker class. To spec a ticket fully with the user in chat first, use the `spec-ticket` skill (`.claude/skills/spec-ticket/SKILL.md`). Don't set `class` or move the ticket yourself. Rough notes are fine too: any `.md` dropped into `factory/tickets/inbox/` gets triaged.

File a ticket instead of doing the work inline when it's outside what the user asked you to do, or when the user asks for something to be "queued", "filed" or put "on the backlog". One ticket per change. Prefer several small tickets over one big one.

**Working with tickets**

- Ticket files live in `factory/tickets/<state>/`; the folder is the state. Read and edit them directly. Change state only with `factory/factory.sh move <id> <state>`, which records it for analysis.
- Judgment calls are lines like `- **call** (who, date): ...` in each ticket's Work log: `grep -rn '^- \*\*call' factory/tickets`.

**When the user asks about the factory** ("how's it going?", "what's blocked?", "what is haiku-pip doing?", "how much usage have we burned?"), find out yourself; don't send them to the mayor. Look; don't touch.

- Start with `factory/factory.sh status`. It shows tickets by state, who's on what, when each session was last active (STALE if 30+ minutes while holding a ticket), plan usage (5-hour and 7-day, with reset times), and tokens today.
- For trends and effectiveness, run `factory/factory.sh report`. It covers merges, bounces, escalations and claim-to-review time per worker and model, Work log counts, and tokens by worker, model, ticket and day.
- For what happened on a ticket, read its file: Spec, Work log, Thread. Code is on branch `t/<id>` (`git log main..t/<id>`, `git diff main...t/<id>`). Screenshots are in `factory/shots/<id>/`. Failed merge output is in `factory/workers/merge-<id>.out`.
- For what a session is doing right now, run `tmux capture-pane -p -t factory:<name> -S -100`. Names are `mayor`, `watchdog`, and those in `factory/pool.txt`. This is read-only; never `send-keys` into factory windows. The mayor and workers sleep (no window) when there's nothing for them and wake automatically on new work; each keeps a notebook of lessons at `factory/workers/<name>/notes.md`.
- For a session's full history, read its transcript. The path is in the latest `"event": "spawned"` line for that name in `factory/history/events.jsonl`. It's JSONL, so search it rather than reading it whole.
- Deploys: `gh run list --branch main --limit 5`.

**When the user answers, decides or asks for something** in chat with you, put it where the factory will see it. The mayor reads tickets whenever it wakes, so nobody needs to talk to it:

- An answer to a blocked ticket: add it to that ticket's Thread in their words (`**milind** (<date>): ...`), then `factory/factory.sh move <id> ready`.
- New work or a change of plan: file a ticket (above), or add a Thread note to the ticket it affects.
- Don't edit or move tickets in `doing/` or `review/` yourself unless the user asks; add a Thread note instead.

Tickets don't have to be code. A ticket asking a worker to flesh out another ticket, write a spec, or split work into new tickets works the same way.

**How work lands**: each ticket is built on branch `t/<id>` in a worker's worktree (`.worktrees/<name>`). The mayor rebases it onto `main`, reruns `pnpm test && pnpm typecheck`, and fast-forwards local `main`. There are no PRs. After merging, the mayor pushes `main` to GitHub. GitHub Actions (`.github/workflows/deploy.yml`) then tests it, deploys it to Cloudflare and smoke-checks it. The mayor watches those runs and turns failures into tickets. Workers verify user-visible changes with screenshots from a local dev server (`factory/shot.mjs`), saved in `factory/shots/<id>/`.

**If you edit the main checkout directly** while the factory runs, commit promptly. The mayor can't fast-forward `main` over uncommitted changes to the same files.

## Always

- Don't spend money without the user: no `pnpm bench run/snapshot/accuracy`. Benchmark costs must be calibrated with the user first. (Factory workers playing a few real games on their own dev server is fine.)
- Deploying the site is fine and wanted often. Deploys happen by pushing `main` (CI deploys it); only the mayor or the user pushes.
- Never read or commit secrets (`.env*`, `.dev.vars*`, `private/`).
- Product copy stays minimal and must not sound LLM-written.
