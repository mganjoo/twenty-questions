# Twenty Questions

Rules and settled decisions: `REQUIREMENTS.md`. Don't re-open them. Setup and commands: `README.md`.

## Work tracking: the factory

Work in this repo goes through a ticket queue (`factory/README.md`). A mayor session triages it and a pool of worker sessions implements it. If you're a factory worker or the mayor, your role prompt has the details; the rest of this section is for everyone else.

**Filing a ticket** (anyone: you, the user, another session):

```sh
FACTORY_ACTOR=<your-name> factory/factory.sh new "<imperative title>"   # prints the file path
```

Then write the body into that file: what's wrong or wanted, where in the code, and how you'd know it's done. A few sentences is enough. The mayor turns it into a full spec and picks the worker class. Don't set `class` or move the ticket yourself. Rough notes are fine too: any `.md` dropped into `factory/tickets/inbox/` gets triaged.

File a ticket instead of doing the work inline when it's outside what the user asked you to do, or when the user asks for something to be "queued", "filed" or put "on the backlog". One ticket per change. Prefer several small tickets over one big one.

**Other commands**

- `factory/factory.sh status`: what's queued, in progress, blocked or done, and who's working on what.
- `factory/factory.sh note <id> "<text>"`: add to a ticket's thread, e.g. to answer a question on a `blocked/` ticket.
- Ticket files live in `factory/tickets/<state>/`. Read them freely. Change state only through the CLI.

**How work lands**: each ticket is built on branch `t/<id>` in a worker's worktree (`.worktrees/<name>`). The mayor rebases it onto `main`, reruns `pnpm test && pnpm typecheck`, and fast-forwards local `main`. There are no PRs and nothing is pushed. The mayor deploys `main` after each cycle that merged something.

**If you edit the main checkout directly** while the factory runs, commit promptly. The mayor can't fast-forward `main` over uncommitted changes to the same files.

## Always

- Don't spend money without the user: no `pnpm bench run/snapshot/accuracy`. Benchmark costs must be calibrated with the user first.
- Deploying the site is fine and wanted often: `factory/factory.sh deploy` ships `main` and smoke-checks it. Deploy from `main` only, after tests pass.
- Never read or commit secrets (`.env*`, `.dev.vars*`, `private/`).
- Product copy stays minimal and must not sound LLM-written.
