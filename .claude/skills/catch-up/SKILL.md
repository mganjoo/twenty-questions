---
name: catch-up
description: Get a fresh session up to speed on this project quickly before discussing, specifying, reviewing or changing anything. Use when you lack project context (new session) and the task needs it, or when the user says "catch up", "get up to speed" or "get context first".
---

# Catch up on the project

Get enough context to talk about the project like someone who works on it. This should be quick: about ten tool calls, run in parallel where you can. Skip anything already in your context. `CLAUDE.md` is loaded automatically.

1. **What it is and what's settled.** Read `README.md` and `REQUIREMENTS.md`. Treat REQUIREMENTS.md as settled decisions.
2. **Where it's heading.** Run `git log --oneline -20`. Recent commits show what's actively changing.
3. **How it's built.** Read `package.json` scripts and list the top level of `src/`, `web/src/` and `test/`. Don't read files yet.
4. **What's in flight.** Run `factory/factory.sh status`. Skim the titles of open tickets and the most recent tickets in `factory/tickets/done/`, so you don't propose something already queued or done.
5. **The topic at hand.** If the conversation has a topic, find its code (grep for the screen, function or concept) and read just those files and their tests.

Stop when you can say, in a few sentences each:
- what the product does and for whom
- how the parts fit (engine, benchmark, web app, worker/relay)
- which decisions are settled
- what's in flight
- where the code for the current topic lives

Don't read the whole codebase, and don't summarize all of this back to the user unless they ask. Give a two- or three-line recap at most, then get on with the task.
