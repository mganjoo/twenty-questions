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

- `factory/factory.sh calls [--kind call|pivot|issue|skip|risk|all]`: every judgment call (or other Work log entry) made on any ticket, newest last.
- `factory/factory.sh status`: what's queued, in progress, blocked or done, and who's working on what.
- `factory/factory.sh note <id> "<text>"`: add to a ticket's thread. The user doesn't run these commands. If they answer a blocked ticket's question in chat with you, record it with `FACTORY_ACTOR=milind factory/factory.sh note <id> "<their answer>"` and move the ticket to `ready`.
- `factory/factory.sh report`: how effective each worker and model has been, from the factory's permanent event history.
- Ticket files live in `factory/tickets/<state>/`. Read them freely. Change state only through the CLI.

Tickets don't have to be code. A ticket asking a worker to flesh out another ticket, write a spec, or split work into new tickets works the same way.

**How work lands**: each ticket is built on branch `t/<id>` in a worker's worktree (`.worktrees/<name>`). The mayor rebases it onto `main`, reruns `pnpm test && pnpm typecheck`, and fast-forwards local `main`. There are no PRs. After each cycle that merged something, the mayor pushes `main` to GitHub (`factory.sh ship`). GitHub Actions (`.github/workflows/deploy.yml`) then tests it, deploys it to Cloudflare and smoke-checks it. The mayor watches those runs (`factory.sh ci`) and turns failures into tickets. Workers verify user-visible changes with screenshots from a local dev server (`factory/shot.mjs`), saved in `factory/shots/<id>/`.

**If you edit the main checkout directly** while the factory runs, commit promptly. The mayor can't fast-forward `main` over uncommitted changes to the same files.

## Always

- Don't spend money without the user: no `pnpm bench run/snapshot/accuracy`. Benchmark costs must be calibrated with the user first.
- Deploying the site is fine and wanted often. Deploys happen by pushing `main` (CI deploys it); only the mayor or the user pushes.
- Never read or commit secrets (`.env*`, `.dev.vars*`, `private/`).
- Product copy stays minimal and must not sound LLM-written.
