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
from data import FactoryMonitor, parse_ticket_file, touches_overlap  # noqa: E402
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
            self.assertIn("Recommendation", t["recommendation"])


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


if __name__ == "__main__":
    unittest.main()
