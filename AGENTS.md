# Twenty Questions

Game rules, setup and commands: `README.md`. The code, its tests and the tickets are the source of truth.

## Getting context

When a task needs project context you don't have yet (a new session about to discuss, specify, review or change something), get it quickly. That's about ten tool calls, in parallel where possible, skipping what you already know:

1. Read `README.md` (what it is and how a game works).
2. Run `git log --oneline -20` to see what's actively changing.
3. Read `package.json` scripts and list `src/`, `web/src/` and `test/`, without reading files yet.
4. Run `factory/factory.sh status` and skim open and recently done ticket titles, so you don't propose what's already queued or done.
5. Find and read only the code (and its tests) for the topic at hand.

Stop when you can explain what the product is, how the parts fit, what's settled, what's in flight, and where the relevant code lives. Don't recap all of it to the user unless they ask.

To check a change in the browser (a real game played locally, with screenshots), see Browser QA in `README.md`: `factory/scripts/shot.mjs` for headless runs, or a live Chrome browser agent against `pnpm dev` when asked.

## Work tracking: the factory

Work in this repo goes through a ticket queue (`factory/README.md`). A mayor session triages it and a pool of worker sessions implements it. If you're a factory worker or the mayor, your role prompt has the details; the rest of this section is for everyone else.

**Filing a ticket** (anyone: you, the user, another session):

```sh
FACTORY_ACTOR=<your-name> factory/factory.sh new "<imperative title>"   # creates it in draft/, prints the path
```

Then write the body into that file: what's wrong or wanted, where in the code, and how you'd know it's done. A few sentences is enough. When it's written, submit it with `factory/factory.sh move <id> inbox`, which wakes the mayor; drafts are never picked up. The mayor turns it into a full spec and picks the worker class. To spec a ticket fully with the user in chat first, use the `spec-ticket` skill (`.agents/skills/spec-ticket/SKILL.md`). Don't set `class` or move the ticket yourself. Rough notes are fine too: any `.md` dropped into `factory/state/tickets/inbox/` gets triaged.

File a ticket instead of doing the work inline when it's outside what the user asked you to do, or when the user asks for something to be "queued", "filed" or put "on the backlog". One ticket per change. Prefer several small tickets over one big one.

**Working with tickets**

- Ticket files live in `factory/state/tickets/<state>/`; the folder is the state. Read and edit them directly. Change state only with `factory/factory.sh move <id> <state>`, which records it for analysis.
- Judgment calls are lines like `- **call** (who, date): ...` in each ticket's Work log: `grep -rn '^- \*\*call' factory/state/tickets`.

**When the user asks about the factory** (progress, blocked tickets, what a worker is doing, usage), find out yourself; don't send them to the mayor. Use the `factory-status` skill (`.agents/skills/factory-status/SKILL.md`). `tmux capture-pane` is read-only; never `send-keys` into factory windows.

**When the user answers, decides or asks for something** in chat with you, put it where the factory will see it. The mayor reads tickets whenever it wakes, so nobody needs to talk to it:

- An answer to a blocked ticket: add it to that ticket's Thread in their words (`**milind** (<date>): ...`), then `factory/factory.sh move <id> ready`.
- New work or a change of plan: file a ticket (above), or add a Thread note to the ticket it affects.
- Don't edit or move tickets in `doing/` or `review/` yourself unless the user asks; add a Thread note instead.

Tickets don't have to be code. A ticket asking a worker to flesh out another ticket, write a spec, or split work into new tickets works the same way.

**If you edit the main checkout directly** while the factory runs, commit promptly. The mayor can't fast-forward `main` over uncommitted changes to the same files.

## Always

- Don't spend money without the user: no `pnpm bench run/snapshot/accuracy`. Benchmark costs must be calibrated with the user first. (Factory workers playing a few real games on their own dev server is fine.)
- Deploying the site is fine and wanted often. Deploys happen by pushing `main` (CI deploys it); only the mayor or the user pushes.
- Never read or commit secrets (`.env*`, `.dev.vars*`, `private/`).
- Product copy stays minimal and must not sound LLM-written.
