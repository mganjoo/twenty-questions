---
name: spec-ticket
description: Flesh out a factory ticket with the user in chat until a worker could pick it up without asking anything. Use when the user wants to spec, flesh out, refine or "think through" a ticket, or describes new work they want specified before it's queued.
---

# Spec a ticket with the user

The goal is a ticket a worker can finish without asking a question. Tickets are markdown files in `factory/tickets/<state>/` (see `CLAUDE.md` and `factory/TEMPLATE.md`). Work on an existing ticket, or create one with `factory/factory.sh new "<imperative title>"`.

## How to run the conversation

- **Read before you ask.** Read the ticket, `REQUIREMENTS.md`, and the code it touches. Don't ask the user anything the repo already answers.
- **Propose, don't interrogate.** For each open point, offer a concrete answer with your recommendation and let the user correct it. Ask one or two things at a time, the ones that change the design most first.
- **Settled is settled.** Decisions in `REQUIREMENTS.md` aren't up for discussion. If the ticket conflicts with them, say so.
- **Stop when it's buildable**, not when it's exhaustive. Small details a worker can reasonably decide go in as "worker's call".
- Write into the ticket file as you go, so nothing is lost if the chat ends.

## What a buildable ticket has

- **Spec:** what to change and why, in a few sentences. Name the files, functions or screens involved. For UI, describe each state (empty, loading, error, success) and mobile versus desktop. Product copy must be minimal and must not sound LLM-written; write the actual strings if they matter.
- **Acceptance:** bullets that someone can check without judgment: a behavior, a test that must exist, a screenshot showing X.
- **Out of scope:** what this ticket deliberately doesn't do, so a worker doesn't widen it.
- **`depends_on`:** ticket ids that must be done first. **`touches`:** paths or globs it will likely edit.
- **Size:** about half a day of focused work at most. Split anything larger into several tickets with `depends_on` between them.
- Leave `class:` empty. The mayor picks it.

## Recording what the user decided

- Every decision the user made goes into the Thread as one line, `**milind** (<YYYY-MM-DD HH:MM>): <decision>`. The mayor and workers treat these as authoritative, and the record survives the chat.
- Judgment calls you made that the user didn't explicitly weigh in on go in the Work log as `- **call** (<your session>, <date>): <what, over what>`, so they stay traceable.
- When the user is happy, add `**milind** (<date>): spec agreed` to the Thread. Leave the ticket in `inbox/`: the mayor still triages it (class, dependencies, overlaps), but it won't rewrite an agreed spec.
