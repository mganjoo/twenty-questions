"""Unit and HTTP integration tests for Wheelhouse Lite."""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

UI_DIR = Path(__file__).resolve().parent.parent
if str(UI_DIR) not in sys.path:
    sys.path.insert(0, str(UI_DIR))

from ansi import ansi_to_html  # noqa: E402
from data import (  # noqa: E402
    FactoryMonitor,
    bound_transcript,
    parse_agy_transcript,
    parse_claude_transcript,
    parse_ticket_file,
    touches_overlap,
)
from server import WheelhouseServer  # noqa: E402


class AnsiTest(unittest.TestCase):
    def test_escapes_html_and_converts_sgr(self) -> None:
        raw = "\x1b[1;32m<ok>\x1b[0m plain \x1b[38;5;196mred\x1b[0m \x1b[38;2;10;20;30mrgb\x1b[0m"
        rendered = ansi_to_html(raw)
        self.assertIn("&lt;ok&gt;", rendered)
        self.assertIn("font-weight:700", rendered)
        self.assertIn("color:#34d399", rendered)
        self.assertIn("color:#ff0000", rendered)
        self.assertIn("color:#0a141e", rendered)
        self.assertEqual(rendered.count("<span"), rendered.count("</span>"))

    def test_strips_non_sgr_csi_and_osc(self) -> None:
        raw = "\x1b]0;Window Title\x07\x1b[2Khello"
        self.assertEqual(ansi_to_html(raw), "hello")


class TicketAndOverlapTest(unittest.TestCase):
    def test_touches_overlap(self) -> None:
        self.assertTrue(touches_overlap(["web/src/styles.css"], ["web/src/styles.css"]))
        self.assertTrue(touches_overlap(["web/src/screens/Home.tsx"], ["web/src/**"]))
        self.assertTrue(touches_overlap(["web/src"], ["web/src/ui.tsx"]))
        self.assertFalse(touches_overlap(["src/engine/rules.ts"], ["web/src/ui.tsx"]))

    def test_parse_blocked_ticket_and_worklog(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "0042-sample.md"
            p.write_text(
                """---
id: 0042
title: Sample blocked ticket
class: opus
assignee:
depends_on: [0001, 0002]
touches: [web/src/ui.tsx, src/engine/**]
filed_by: mayor
created: 2026-12-01 10:00
---

## Spec

Do the thing.

## Acceptance

- Works on mobile.

## Work log

- **call** (opus-neon, 2026-12-01 10:15): Kept layout compact over two-column.
- **risk** (mayor, 2026-12-01 10:30): Touches shared stylesheet.

## Thread

**mayor** (2026-12-01 10:35): asked Milind: Should we keep the old header or replace it? Recommendation: replace it to save 48px on mobile.
""",
                encoding="utf-8",
            )
            t = parse_ticket_file(p, "blocked")
            self.assertEqual(t["id"], "0042")
            self.assertEqual(t["depends_on"], ["0001", "0002"])
            self.assertEqual(t["touches"], ["web/src/ui.tsx", "src/engine/**"])
            self.assertEqual(len(t["worklog"]), 2)
            self.assertEqual(t["worklog"][0]["kind"], "call")
            self.assertEqual(t["worklog"][1]["kind"], "risk")
            self.assertIn("asked Milind", t["question"])
            self.assertEqual(t["recommendation"], "replace it to save 48px on mobile.")
            self.assertEqual(t["reply_followup"], [])

    def test_recommendation_is_only_the_recommendation_part(self) -> None:
        cases = {
            "**mayor** (2026-12-03 11:11): asked Milind: Should we use 8s or 15s? Recommendation: 15s to tolerate cold D1 reads.": "15s to tolerate cold D1 reads.",
            "**mayor** (2026-12-03 11:11): asked Milind: A or B? Recommend A.": "A.",
            "**mayor** (2026-12-03 11:11): asked Milind: Which step?\nRecommended: step 1 pnpm bench adversarial with a small --budget per category first. Then review.": "step 1 pnpm bench adversarial with a small --budget per category first.",
            # No recommend-word: no recommendation at all.
            "**mayor** (2026-12-03 11:11): asked Milind: Should we ship it or wait?": None,
            # Recommendation-only question: the extracted part is not the whole question, so it stays.
            "**mayor** (2026-12-03 11:11): asked Milind: Recommendation: ship it.": "ship it.",
            # Nothing after the marker: no recommendation.
            "**mayor** (2026-12-03 11:11): asked Milind: Recommended:": None,
        }
        with tempfile.TemporaryDirectory() as tmp:
            for i, (thread_line, expected) in enumerate(cases.items()):
                p = Path(tmp) / f"0{i:03d}-rec.md"
                p.write_text(
                    f"---\nid: 0{i:03d}\ntitle: Rec\nclass: haiku\nassignee:\ndepends_on: []\ntouches: []\n---\n\n## Thread\n\n{thread_line}\n",
                    encoding="utf-8",
                )
                t = parse_ticket_file(p, "blocked")
                self.assertEqual(t["recommendation"], expected, thread_line)

    def test_parse_blocked_reply_followup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            # 1. Milind filed ticket before mayor asked Milind -> no followup
            p_before = Path(tmp) / "0050-before.md"
            p_before.write_text(
                """---
id: 0050
title: Filed by milind
class: opus
---

## Thread

**milind** (2026-12-03 01:58): Initial idea text.

**mayor** (2026-12-03 02:25): triaged

**mayor** (2026-12-03 10:40): asked Milind: Ready to stage, confirm?
""",
                encoding="utf-8",
            )
            t_before = parse_ticket_file(p_before, "blocked")
            self.assertEqual(t_before["reply_followup"], [])

            # 2. Milind replied after mayor asked Milind, worker claimed and answered
            #    (including out-of-order clock strings like 10:40 -> 10:17 -> 10:19)
            p_answered = Path(tmp) / "0066-answered.md"
            p_answered.write_text(
                """---
id: 0066
title: Answered after reply
class: opus
---

## Thread

**mayor** (2026-12-03 10:40): asked Milind: Need preview D1 first.

**milind** (2026-12-03 10:17): Can you pipe local secrets instead?

**opus-neon** (2026-12-03 10:17): claimed

**opus-neon** (2026-12-03 10:19): Hard rules forbid reading .dev.vars; please run 0068 once.

**mayor** (2026-12-03 10:21): Confirmed, needs manual Cloudflare step.
""",
                encoding="utf-8",
            )
            t_ans = parse_ticket_file(p_answered, "blocked")
            self.assertEqual(len(t_ans["reply_followup"]), 3)
            self.assertEqual(t_ans["reply_followup"][0]["who"], "milind")
            self.assertIn("pipe local secrets", t_ans["reply_followup"][0]["text"])
            self.assertEqual(t_ans["reply_followup"][1]["who"], "opus-neon")
            self.assertIn("Hard rules forbid", t_ans["reply_followup"][1]["text"])
            self.assertEqual(t_ans["reply_followup"][2]["who"], "mayor")
            self.assertIn("Confirmed", t_ans["reply_followup"][2]["text"])

            # Same file parsed in ready/ has no blocked followup
            t_ready = parse_ticket_file(p_answered, "ready")
            self.assertEqual(t_ready["reply_followup"], [])

            # 3. Multiple milind replies: only latest milind reply + entries after it
            p_multi = Path(tmp) / "0067-multi.md"
            p_multi.write_text(
                """---
id: 0067
title: Multiple rounds
class: opus
---

## Thread

**mayor** (2026-12-03 09:00): asked Milind: Pick A or B?

**milind** (2026-12-03 09:10): First question

**opus-atlas** (2026-12-03 09:15): First answer

**milind** (2026-12-03 09:20): Second question

**opus-atlas** (2026-12-03 09:21): claimed

**opus-atlas** (2026-12-03 09:25): Second answer
""",
                encoding="utf-8",
            )
            t_multi = parse_ticket_file(p_multi, "blocked")
            self.assertEqual(
                [(e["who"], e["text"]) for e in t_multi["reply_followup"]],
                [("milind", "Second question"), ("opus-atlas", "Second answer")],
            )

            # 4. Newer mayor "asked Milind" after milind reply resets followup
            p_newer_q = Path(tmp) / "0068-newer-q.md"
            p_newer_q.write_text(
                """---
id: 0068
title: Newer mayor question
class: opus
---

## Thread

**mayor** (2026-12-03 02:45): asked Milind: Do steps 1-2.

**milind** (2026-12-03 10:18): Isn't this duplicated?

**opus-atlas** (2026-12-03 10:19): Not a duplicate.

**mayor** (2026-12-03 11:20): asked Milind: Not a duplicate; please run step 1-2.
""",
                encoding="utf-8",
            )
            t_newer = parse_ticket_file(p_newer_q, "blocked")
            self.assertEqual(t_newer["reply_followup"], [])
            self.assertIn("Not a duplicate; please run step 1-2.", t_newer["question"])


CLAUDE_LINES = [
    {"type": "file-history-snapshot", "snapshot": {"x": 1}},
    {"type": "user", "timestamp": "2026-12-01T19:00:00Z", "message": {"role": "user", "content": "You're awake."}},
    {"type": "user", "isMeta": True, "timestamp": "2026-12-01T19:00:00Z", "message": {"role": "user", "content": "meta noise"}},
    {"type": "api-request-blob", "message": {"content": [{"type": "text", "text": "blob noise"}]}},
    {"type": "assistant", "timestamp": "2026-12-01T19:00:01Z", "message": {"role": "assistant", "content": [
        {"type": "thinking", "thinking": "", "signature": "sig"},
        {"type": "text", "text": "Claiming a ticket."},
        {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "factory.sh claim", "description": "Claim a ticket"}},
    ]}},
    {"type": "user", "timestamp": "2026-12-01T19:00:02Z", "message": {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": "t1", "content": "x" * 5000, "is_error": False},
    ]}},
    {"type": "assistant", "isSidechain": True, "timestamp": "2026-12-01T19:00:03Z", "message": {"content": [{"type": "text", "text": "subagent"}]}},
    {"type": "assistant", "timestamp": "2026-12-01T19:00:04Z", "message": {"content": [
        {"type": "tool_use", "id": "t2", "name": "Read", "input": {"file_path": "/a.md"}},
    ]}},
    {"type": "user", "timestamp": "2026-12-01T19:00:05Z", "message": {"content": [
        {"type": "tool_result", "tool_use_id": "t2", "content": [{"type": "text", "text": "no such file"}], "is_error": True},
    ]}},
]

AGY_LINES = [
    {"step_index": 0, "type": "USER_INPUT", "created_at": "2026-12-01T19:00:00Z", "content": "<USER_REQUEST>wake</USER_REQUEST>"},
    {"step_index": 1, "type": "PLANNER_RESPONSE", "created_at": "2026-12-01T19:00:01Z", "thinking": "Look first.",
     "tool_calls": [
         {"name": "read_file", "args": {"Path": '"/notes.md"'}},
         {"name": "run_command", "args": {"CommandLine": '"ls"', "toolSummary": '"List files"'}},
     ]},
    {"step_index": 2, "type": "GENERIC", "status": "DONE", "created_at": "2026-12-01T19:00:02Z",
     "content": "Created At: 2026-12-01T11:00:02-08:00\nCompleted At: 2026-12-01T11:00:02-08:00\n1: # notes"},
    {"step_index": 3, "type": "GENERIC", "status": "ERROR", "error": "boom", "created_at": "2026-12-01T19:00:03Z",
     "content": "Created At: x\nEncountered error"},
    {"step_index": 4, "type": "SYSTEM_MESSAGE", "created_at": "2026-12-01T19:00:04Z", "content": "task done"},
    {"step_index": 5, "type": "PLANNER_RESPONSE", "created_at": "2026-12-01T19:00:05Z", "content": "All done."},
]


def _write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\nnot json\n", encoding="utf-8")


class TranscriptParseTest(unittest.TestCase):
    def test_claude_transcript_pairs_tools_and_skips_noise(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "s.jsonl"
            _write_jsonl(p, CLAUDE_LINES)
            entries = parse_claude_transcript(str(p))
        self.assertEqual([e["kind"] for e in entries], ["user", "assistant", "tool", "tool"])
        self.assertEqual(entries[1]["text"], "Claiming a ticket.")
        bash = entries[2]
        self.assertEqual((bash["name"], bash["summary"]), ("Bash", "Claim a ticket"))
        self.assertTrue(bash["output_clipped"])
        self.assertLess(len(bash["output"]), 5000)
        read = entries[3]
        self.assertEqual(read["summary"], "/a.md")
        self.assertTrue(read["is_error"])
        self.assertEqual(read["output"], "no such file")
        joined = json.dumps(entries)
        for noise in ("meta noise", "blob noise", "subagent", "sig"):
            self.assertNotIn(noise, joined)

    def test_agy_transcript_pairs_generic_results_in_order(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "transcript.jsonl"
            _write_jsonl(p, AGY_LINES)
            entries = parse_agy_transcript(str(p))
        self.assertEqual([e["kind"] for e in entries], ["user", "thinking", "tool", "tool", "system", "assistant"])
        read, cmd = entries[2], entries[3]
        self.assertEqual((read["name"], read["summary"], read["output"]), ("read_file", "/notes.md", "1: # notes"))
        self.assertFalse(read["is_error"])
        self.assertEqual(cmd["summary"], "List files")
        self.assertIn('"CommandLine": "ls"', cmd["input"])
        self.assertTrue(cmd["is_error"])
        self.assertEqual(entries[-1]["text"], "All done.")

    def test_bound_keeps_most_recent(self) -> None:
        entries = [{"kind": "assistant", "ts": None, "text": str(i), "clipped": False} for i in range(1000)]
        kept, omitted = bound_transcript(entries)
        self.assertEqual(len(kept) + omitted, 1000)
        self.assertEqual(kept[-1]["text"], "999")
        self.assertGreater(omitted, 0)


class ServerIntegrationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        fdir = self.root / "factory"
        sdir = fdir / "state"
        for st in ("draft", "inbox", "ready", "doing", "review", "blocked", "done"):
            (sdir / "tickets" / st).mkdir(parents=True, exist_ok=True)
        (sdir / "workers" / "mayor").mkdir(parents=True, exist_ok=True)
        (sdir / "workers" / "opus-neon").mkdir(parents=True, exist_ok=True)
        (sdir / "history").mkdir(parents=True, exist_ok=True)
        (sdir / "shots" / "0010").mkdir(parents=True, exist_ok=True)

        (fdir / "pool.txt").write_text(
            "# name class runner model port\nopus-neon opus agy gemini-4-neon-high 5306\n",
            encoding="utf-8",
        )
        (sdir / "workers" / "mayor" / "notes.md").write_text("# Mayor notes\nAll good.\n", encoding="utf-8")
        (sdir / "workers" / "usage.json").write_text(
            json.dumps(
                {
                    "rate_limits": {
                        "five_hour": {"used_percentage": 12, "resets_at": time.time() + 3600},
                        "seven_day": {"used_percentage": 34, "resets_at": time.time() + 86400},
                    }
                }
            ),
            encoding="utf-8",
        )
        (sdir / "shots" / "0010" / "mobile.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        (sdir / "workers" / "merge-0010.out").write_text("test failed on line 12\n", encoding="utf-8")

        # Tickets: 0009 doing, 0010 review, 0011 ready (overlaps 0009), 0012 ready (depends on 0010), 0013 blocked
        (sdir / "tickets" / "doing" / "0009-active.md").write_text(
            "---\nid: 0009\ntitle: Active ticket\nclass: opus\nassignee: opus-neon\ndepends_on: []\ntouches: [web/src/styles.css]\n---\n\n## Spec\nActive\n",
            encoding="utf-8",
        )
        (sdir / "tickets" / "review" / "0010-review.md").write_text(
            "---\nid: 0010\ntitle: In review\nclass: opus\nassignee: opus-neon\ndepends_on: []\ntouches: [src/a.ts]\n---\n\n## Spec\nReview\n\n## Work log\n\n- **call** (opus-neon, 2026-12-01 12:00): Used helper.\n",
            encoding="utf-8",
        )
        (sdir / "tickets" / "ready" / "0011-overlap.md").write_text(
            "---\nid: 0011\ntitle: Overlapping\nclass: opus\nassignee:\ndepends_on: []\ntouches: [web/src/styles.css]\n---\n",
            encoding="utf-8",
        )
        (sdir / "tickets" / "ready" / "0012-dep.md").write_text(
            "---\nid: 0012\ntitle: Waiting on dep\nclass: opus\nassignee:\ndepends_on: [0010]\ntouches: [docs/x.md]\n---\n",
            encoding="utf-8",
        )
        (sdir / "tickets" / "blocked" / "0013-question.md").write_text(
            "---\nid: 0013\ntitle: Need decision\nclass: opus\nassignee:\ndepends_on: []\ntouches: []\n---\n\n## Spec\nChoose A or B.\n\n## Thread\n\n**mayor** (2026-12-01 13:00): asked Milind: A or B? Recommend A.\n",
            encoding="utf-8",
        )

        # Events log
        events = [
            {"ts": "2026-12-01T11:00:00-08:00", "actor": "ensure", "event": "spawned", "worker": "opus-neon", "model": "gemini-4-neon-high"},
            {"ts": "2026-12-01T11:01:00-08:00", "actor": "opus-neon", "event": "claimed", "ticket": "0010", "class": "opus", "worker": "opus-neon"},
            {"ts": "2026-12-01T11:11:00-08:00", "actor": "opus-neon", "event": "moved", "ticket": "0010", "from": "doing", "to": "review", "assignee": "opus-neon"},
        ]
        (sdir / "history" / "events.jsonl").write_text(
            "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
        )

        # Fake factory.sh to test reply & new without touching real tmux/git
        cli = fdir / "factory.sh"
        cli.write_text(
            """#!/usr/bin/env bash
set -euo pipefail
STATE="$(cd "$(dirname "$0")" && pwd)/state"
cmd="$1"; shift
case "$cmd" in
  move)
    id="$1"; dest="$2"; note="${3:-}"
    f=$(ls "$STATE"/tickets/*/"$id"-*.md | head -1)
    if [[ -n "$note" ]]; then
      printf '\\n**%s** (2026-12-02 01:00): %s\\n' "${FACTORY_ACTOR:-someone}" "$note" >>"$f"
    fi
    mv "$f" "$STATE/tickets/$dest/"
    ;;
  new)
    title="$1"
    p="$STATE/tickets/draft/0099-new-idea.md"
    cat >"$p" <<EOF
---
id: 0099
title: $title
class:
assignee:
depends_on: []
touches: []
filed_by: ${FACTORY_ACTOR:-someone}
created: 2026-12-02 01:00
---

## Spec

## Acceptance

## Work log

## Thread
EOF
    echo "$p"
    ;;
esac
""",
            encoding="utf-8",
        )
        cli.chmod(cli.stat().st_mode | stat.S_IXUSR)

        self.monitor = FactoryMonitor(self.root)
        # Avoid shelling out to real gh/tmux in unit test
        self.monitor.live_tmux_windows = lambda: set()  # type: ignore[method-assign]
        self.monitor._fetch_gh_runs = lambda: {"ok": True, "error": None, "runs": [], "latest": None, "fetched_at": "2026-12-02T01:00:00-08:00"}  # type: ignore[method-assign]

        self.server = WheelhouseServer(("127.0.0.1", 0), self.monitor, "/personal/apps/factory")
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.stop_event.set()
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.port}{path}"

    def test_healthz_and_prefix_routes(self) -> None:
        with urlopen(self._url("/personal/apps/factory/healthz")) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(json.loads(resp.read()), {"status": "ok"})

        with urlopen(self._url("/personal/apps/factory/")) as resp:
            self.assertEqual(resp.status, 200)
            self.assertIn(b"Wheelhouse", resp.read())

        with self.assertRaises(HTTPError) as ctx:
            urlopen(self._url("/wrong-prefix/healthz"))
        self.assertEqual(ctx.exception.code, 404)

    def test_overview_wait_reasons_and_shots(self) -> None:
        with urlopen(self._url("/personal/apps/factory/api/overview")) as resp:
            data = json.loads(resp.read())

        self.assertEqual(data["counts"]["blocked"], 1)
        self.assertEqual(data["counts"]["review"], 1)
        self.assertEqual(data["tickets"]["review"][0]["merge_out"], "test failed on line 12")
        ready = {t["id"]: t for t in data["tickets"]["ready"]}
        self.assertEqual(ready["0011"]["overlaps"], ["0009"])
        self.assertEqual(ready["0012"]["waiting_on"], ["0010"])
        self.assertEqual(len(data["gallery"]), 1)
        self.assertEqual(data["gallery"][0]["ticket_id"], "0010")
        self.assertEqual(len(data["worklog_digest"]), 1)
        self.assertEqual(data["scorecard"]["by_worker"][0]["name"], "opus-neon")

        # Valid shot serves PNG
        with urlopen(self._url("/personal/apps/factory/api/shots/0010/mobile.png")) as resp:
            self.assertEqual(resp.status, 200)
            self.assertTrue(resp.read().startswith(b"\x89PNG"))

        # Path traversal blocked
        with self.assertRaises(HTTPError) as ctx:
            urlopen(self._url("/personal/apps/factory/api/shots/0010/..%2F..%2Fpool.txt"))
        self.assertEqual(ctx.exception.code, 404)

    def test_sse_asleep_fallback(self) -> None:
        with urlopen(self._url("/personal/apps/factory/api/tmux/mayor/stream"), timeout=4) as resp:
            self.assertIn("text/event-stream", resp.headers.get("Content-Type", ""))
            lines = []
            for _ in range(3):
                line = resp.readline().decode("utf-8")
                lines.append(line)
                if line == "\n":
                    break
            joined = "".join(lines)
            self.assertIn("event: asleep", joined)
            self.assertIn("Mayor notes", joined)

    def _origin(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _fetch_token(self) -> str:
        with urlopen(self._url("/personal/apps/factory/")) as resp:
            html = resp.read().decode("utf-8")
        marker = '<meta name="wheelhouse-token" content="'
        start = html.index(marker) + len(marker)
        end = html.index('"', start)
        return html[start:end]

    def test_reply_blocked_and_create_idea(self) -> None:
        token = self._fetch_token()
        headers = {
            "Content-Type": "application/json",
            "Origin": self._origin(),
            "X-Wheelhouse-Token": token,
        }
        req = Request(
            self._url("/personal/apps/factory/api/tickets/0013/reply"),
            data=json.dumps({"reply": "Go with A"}).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            out = json.loads(resp.read())
            self.assertEqual(out["state"], "ready")

        moved = self.root / "factory" / "state" / "tickets" / "ready" / "0013-question.md"
        self.assertTrue(moved.is_file())
        self.assertIn("**milind**", moved.read_text(encoding="utf-8"))
        self.assertIn("Go with A", moved.read_text(encoding="utf-8"))

        req_new = Request(
            self._url("/personal/apps/factory/api/tickets/new"),
            data=json.dumps({"title": "Add dark mode toggle", "body": "Put it in the top bar."}).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urlopen(req_new) as resp:
            self.assertEqual(resp.status, 201)
            out_new = json.loads(resp.read())
            self.assertEqual(out_new["ticket_id"], "0099")
            self.assertEqual(out_new["state"], "inbox")

        created = self.root / "factory" / "state" / "tickets" / "inbox" / "0099-new-idea.md"
        self.assertTrue(created.is_file())
        self.assertIn("Put it in the top bar.", created.read_text(encoding="utf-8"))

    def test_rejects_dns_rebinding_and_cross_site_posts(self) -> None:
        token = self._fetch_token()

        # Unknown Host header (DNS rebinding) rejected on GET
        req_host = Request(
            self._url("/personal/apps/factory/api/overview"),
            headers={"Host": "evil.example:8820"},
        )
        with self.assertRaises(HTTPError) as ctx:
            urlopen(req_host)
        self.assertEqual(ctx.exception.code, 403)

        # POST with non-JSON Content-Type rejected (blocks simple no-CORS forms)
        req_ct = Request(
            self._url("/personal/apps/factory/api/tickets/new"),
            data=b'{"title":"x"}',
            headers={
                "Content-Type": "text/plain",
                "Origin": self._origin(),
                "X-Wheelhouse-Token": token,
            },
            method="POST",
        )
        with self.assertRaises(HTTPError) as ctx:
            urlopen(req_ct)
        self.assertEqual(ctx.exception.code, 415)

        # POST with cross-site Origin rejected
        req_origin = Request(
            self._url("/personal/apps/factory/api/tickets/new"),
            data=b'{"title":"x"}',
            headers={
                "Content-Type": "application/json",
                "Origin": "https://evil.example",
                "X-Wheelhouse-Token": token,
            },
            method="POST",
        )
        with self.assertRaises(HTTPError) as ctx:
            urlopen(req_origin)
        self.assertEqual(ctx.exception.code, 403)

        # POST missing Origin rejected
        req_no_origin = Request(
            self._url("/personal/apps/factory/api/tickets/new"),
            data=b'{"title":"x"}',
            headers={
                "Content-Type": "application/json",
                "X-Wheelhouse-Token": token,
            },
            method="POST",
        )
        with self.assertRaises(HTTPError) as ctx:
            urlopen(req_no_origin)
        self.assertEqual(ctx.exception.code, 403)

        # POST with missing or wrong CSRF token rejected
        req_bad_tok = Request(
            self._url("/personal/apps/factory/api/tickets/new"),
            data=b'{"title":"x"}',
            headers={
                "Content-Type": "application/json",
                "Origin": self._origin(),
                "X-Wheelhouse-Token": "wrong-token",
            },
            method="POST",
        )
        with self.assertRaises(HTTPError) as ctx:
            urlopen(req_bad_tok)
        self.assertEqual(ctx.exception.code, 403)

        # Verify no ticket was created by any rejected request
        self.assertFalse((self.root / "factory" / "state" / "tickets" / "inbox" / "0099-new-idea.md").exists())

    def test_awake_worker_without_ticket_is_stale_when_silent(self) -> None:
        # Remove doing/ ticket so opus-neon holds no ticket, but simulate an awake hung pane.
        for p in (self.root / "factory" / "state" / "tickets" / "doing").glob("*.md"):
            p.unlink()
        self.monitor.live_tmux_windows = lambda: {"opus-neon"}  # type: ignore[method-assign]
        with urlopen(self._url("/personal/apps/factory/api/overview")) as resp:
            data = json.loads(resp.read())
        neon = next(c for c in data["crew"] if c["name"] == "opus-neon")
        self.assertTrue(neon["awake"])
        self.assertIsNone(neon["active_ticket"])
        self.assertTrue(neon["stale"])
        self.assertIn("opus-neon", data["castellan"]["stale_workers"])

    def _add_transcript_sessions(self) -> dict[str, str]:
        sdir = self.root / "factory" / "state"
        claude_dir = self.root / "home" / "claude"
        brain_dir = self.root / "home" / "brain"
        self.monitor.claude_projects_dir = claude_dir
        self.monitor.agy_brain_dir = brain_dir
        old_sid, new_sid, agy_sid, missing_sid = (
            "aaaaaaaa-0000-0000-0000-000000000001",
            "aaaaaaaa-0000-0000-0000-000000000002",
            "bbbbbbbb-0000-0000-0000-000000000001",
            "aaaaaaaa-0000-0000-0000-000000000003",
        )
        _write_jsonl(claude_dir / "proj" / f"{old_sid}.jsonl", CLAUDE_LINES[:2])
        _write_jsonl(claude_dir / "proj" / f"{new_sid}.jsonl", CLAUDE_LINES)
        cid = "cccccccc-0000-0000-0000-000000000001"
        log = sdir / "workers" / "opus-neon" / "sessions" / f"{agy_sid}.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        log.write_text(f"Created conversation {cid}\n", encoding="utf-8")
        _write_jsonl(brain_dir / cid / ".system_generated" / "logs" / "transcript.jsonl", AGY_LINES)
        outside = self.root / "outside.jsonl"
        _write_jsonl(outside, CLAUDE_LINES)
        events = [
            {"ts": "2026-12-01T12:00:00-08:00", "event": "spawned", "worker": "mayor", "runner": "claude", "model": "opus",
             "session": old_sid, "transcript": str(claude_dir / "proj" / f"{old_sid}.jsonl")},
            {"ts": "2026-12-01T12:05:00-08:00", "actor": "mayor", "event": "moved", "ticket": "0011", "from": "inbox", "to": "ready"},
            {"ts": "2026-12-01T13:00:00-08:00", "event": "spawned", "worker": "mayor", "runner": "claude", "model": "opus",
             "session": new_sid, "transcript": str(claude_dir / "proj" / f"{new_sid}.jsonl")},
            {"ts": "2026-12-01T13:01:00-08:00", "actor": "mayor", "event": "moved", "ticket": "0013", "from": "inbox", "to": "blocked"},
            {"ts": "2026-12-01T13:02:00-08:00", "actor": "opus-neon", "event": "moved", "ticket": "0009", "from": "ready", "to": "doing"},
            {"ts": "2026-12-01T13:03:00-08:00", "event": "spawned", "worker": "opus-neon", "runner": "agy", "model": "gemini-4-neon-high",
             "session": agy_sid, "log": str(log)},
            {"ts": "2026-12-01T13:04:00-08:00", "event": "spawned", "worker": "watchdog", "runner": "claude",
             "session": "dddddddd-0000-0000-0000-000000000001", "transcript": str(outside)},
            {"ts": "2026-12-01T13:05:00-08:00", "event": "spawned", "worker": "mayor", "runner": "claude",
             "session": missing_sid, "transcript": str(outside)},
        ]
        with (sdir / "history" / "events.jsonl").open("a", encoding="utf-8") as fh:
            for e in events:
                fh.write(json.dumps(e) + "\n")
        return {"old": old_sid, "new": new_sid, "agy": agy_sid, "missing": missing_sid}

    def _get(self, path: str) -> tuple[int, dict]:
        try:
            with urlopen(self._url("/personal/apps/factory" + path)) as resp:
                return resp.status, json.loads(resp.read())
        except HTTPError as err:
            return err.code, json.loads(err.read())

    def test_transcript_sessions_and_selection(self) -> None:
        sids = self._add_transcript_sessions()

        # Latest mayor session points outside the Claude projects dir: listed, but never read.
        status, data = self._get("/api/transcript/mayor")
        self.assertEqual(status, 200)
        self.assertEqual([s["session"] for s in data["sessions"]], [sids["missing"], sids["new"], sids["old"]])
        self.assertEqual(data["session"], sids["missing"])
        self.assertEqual(data["entries"], [])
        self.assertTrue(data["error"])
        self.assertNotIn("_event", data["sessions"][0])
        self.assertNotIn("transcript", data["sessions"][0])

        status, data = self._get(f"/api/transcript/mayor?session={sids['new']}")
        self.assertEqual(status, 200)
        self.assertIsNone(data["error"])
        self.assertEqual([e["kind"] for e in data["entries"]], ["user", "assistant", "tool", "tool"])
        new = next(s for s in data["sessions"] if s["session"] == sids["new"])
        self.assertEqual(new["tickets"], ["0013"])
        old = next(s for s in data["sessions"] if s["session"] == sids["old"])
        self.assertEqual(old["tickets"], ["0011"])

        status, data = self._get("/api/transcript/opus-neon")
        self.assertEqual(status, 200)
        self.assertEqual(data["session"], sids["agy"])
        self.assertEqual(data["sessions"][0]["runner"], "agy")
        self.assertEqual(data["entries"][-1]["text"], "All done.")

    def test_transcript_rejects_unknown_seat_and_session(self) -> None:
        sids = self._add_transcript_sessions()
        for path in (
            "/api/transcript/nobody",
            "/api/transcript/watchdog",
            "/api/transcript/..%2F..%2Fetc",
            f"/api/transcript/opus-neon?session={sids['new']}",
            "/api/transcript/mayor?session=../../outside",
        ):
            status, data = self._get(path)
            self.assertEqual(status, 404, path)
            self.assertIn("error", data)

    def test_transcript_with_no_sessions(self) -> None:
        status, data = self._get("/api/transcript/mayor")
        self.assertEqual(status, 200)
        self.assertEqual((data["sessions"], data["session"], data["entries"]), ([], None, []))


if __name__ == "__main__":
    unittest.main()
