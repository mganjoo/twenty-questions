"""Command line: snapshot reference articles and play games.

  tq wiki ibn-battuta
  tq play ibn-battuta --guesser anthropic:claude-opus-5-5@medium \
                      --answerer anthropic:claude-opus-5-5@medium [--reveal-category]
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict
from datetime import datetime
from pathlib import Path

from .game import play
from .models import ModelSpec
from .wiki import fetch_article, to_markdown

ROOT = Path(__file__).resolve().parent.parent
TARGETS = ROOT / "targets"
RUNS = ROOT / "runs"


def load_target(target_id: str) -> dict:
    return json.loads((TARGETS / f"{target_id}.json").read_text())


def reference_path(target_id: str) -> Path:
    return TARGETS / f"{target_id}.wiki.md"


def cmd_wiki(args) -> None:
    target = load_target(args.target)
    path = reference_path(args.target)
    if path.exists() and not args.force:
        sys.exit(f"{path} exists; pass --force to refresh the snapshot")
    md = to_markdown(fetch_article(target.get("wikipedia", target["name"])))
    path.write_text(md)
    print(f"wrote {path} ({len(md):,} chars, ~{len(md) // 4:,} tokens)")


def print_event(e: dict) -> None:
    if e["type"] == "question":
        ans = e["answer"].replace("i_dont_know", "i don't know").replace("_", " ").upper()
        print(f"{e['turn']:>2}. Q: {e['question']}\n    A: {ans}   [{' '.join(e['reason'].split())}]")
        if e["lookups"]:
            print("       looked up: " + "; ".join(
                f"search {l['input']['query']!r}" if l["tool"] == "search_reference"
                else f"read lines {l['input']['start_line']}+{l['input']['num_lines']}"
                for l in e["lookups"]))
        if e["cited_unseen"]:
            print(f"       (cited lines it never looked up: {e['cited_unseen']})")
        for r in e["rejected_replies"]:
            print(f"       (rejected reply: {r[:150]!r})")
    elif e["type"] == "guess":
        mark = "CORRECT" if e["correct"] else "wrong"
        print(f"{e['turn']:>2}. GUESS: {e['guess']} -> {mark}   [{e['rationale']}]")
    else:
        print(f"    (no tool call) {e['text'][:200]}")


def cmd_play(args) -> None:
    target = load_target(args.target)
    path = reference_path(args.target)
    if not path.exists():
        sys.exit(f"no reference at {path}; run `tq wiki {args.target}` first")
    guesser, answerer = ModelSpec.parse(args.guesser), ModelSpec.parse(args.answerer)
    print(f"target={target['name']}  guesser={guesser}  answerer={answerer}  "
          f"reveal_category={args.reveal_category}\n")
    result = play(target, path.read_text(), guesser, answerer, args.reveal_category, print_event,
                  answerer_history=not args.no_answerer_history)
    outcome = f"WON in {result.turns_used}" if result.won else f"LOST after {result.turns_used}"
    print(f"\n{outcome} turns" + (f"  (error: {result.error})" if result.error else ""))
    print(f"usage: {json.dumps(result.usage)}")
    RUNS.mkdir(exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    out = RUNS / f"{stamp}-{args.target}-{guesser.model}-vs-{answerer.model}.json"
    out.write_text(json.dumps(asdict(result), indent=2))
    print(f"transcript: {out}")


def main() -> None:
    p = argparse.ArgumentParser(prog="tq")
    sub = p.add_subparsers(required=True)

    w = sub.add_parser("wiki", help="snapshot the target's Wikipedia article as Markdown")
    w.add_argument("target")
    w.add_argument("--force", action="store_true")
    w.set_defaults(func=cmd_wiki)

    g = sub.add_parser("play", help="play one game")
    g.add_argument("target")
    g.add_argument("--guesser", default="anthropic:claude-opus-5-5@medium")
    g.add_argument("--answerer", default="anthropic:claude-opus-5-5@medium")
    g.add_argument("--reveal-category", action="store_true")
    g.add_argument("--no-answerer-history", action="store_true",
                   help="answerer sees only the current question (for comparison)")
    g.set_defaults(func=cmd_play)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
