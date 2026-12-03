"""Read-only factory state inspection and scoped factory.sh actions for Wheelhouse Lite.

Reads directly from `factory/state/` with zero database. All state mutations go
exclusively through `factory/factory.sh` (as `FACTORY_ACTOR=milind`).
Never sends input to tmux sessions (`capture-pane` is strictly read-only).
"""

from __future__ import annotations

import fnmatch
import glob
import hashlib
import json
import os
import re
import statistics
import subprocess
import threading
import time
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from ansi import ansi_to_html

STATES = ("draft", "inbox", "ready", "doing", "review", "blocked", "done")
WORKLOG_KINDS = ("call", "risk", "pivot", "issue", "skip")
TOK_FIELDS = (
    "input_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
    "output_tokens",
)
STALE_MIN = 30
TMUX_SESSION = "factory"

_WORKLOG_RE = re.compile(
    r"^- \*\*(call|pivot|issue|skip|risk)\*\*\s*\(([^,)]+)(?:,\s*([^)]+))?\):\s*(.+)$",
    re.MULTILINE,
)
_THREAD_ENTRY_RE = re.compile(
    r"^\*\*([^*]+)\*\*\s*\(([^)]+)\):\s*(.*)$"
)
_SAFE_ID_RE = re.compile(r"^[0-9]{1,6}$")
_SAFE_SHOT_FILE_RE = re.compile(r"^[A-Za-z0-9._-]+\.(?:png|jpg|jpeg|webp)$", re.IGNORECASE)


@dataclass
class FactoryPaths:
    repo_root: Path
    factory_dir: Path
    state_dir: Path
    tickets_dir: Path
    workers_dir: Path
    history_dir: Path
    shots_dir: Path
    pool_file: Path
    cli_path: Path

    @classmethod
    def from_repo(cls, repo_root: Path) -> FactoryPaths:
        root = repo_root.resolve()
        fdir = root / "factory"
        sdir = fdir / "state"
        return cls(
            repo_root=root,
            factory_dir=fdir,
            state_dir=sdir,
            tickets_dir=sdir / "tickets",
            workers_dir=sdir / "workers",
            history_dir=sdir / "history",
            shots_dir=sdir / "shots",
            pool_file=fdir / "pool.txt",
            cli_path=fdir / "factory.sh",
        )


def _run(
    argv: list[str],
    *,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    timeout: float = 8.0,
) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            argv,
            cwd=str(cwd) if cwd else None,
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError) as exc:
        return subprocess.CompletedProcess(argv, 127, "", str(exc))


def parse_list_field(raw: str) -> list[str]:
    """Parse YAML-ish inline list like `[a, b]` or `[]` matching factory.sh."""
    cleaned = raw.strip()
    if not cleaned or cleaned == "[]":
        return []
    cleaned = cleaned.strip("[]")
    items: list[str] = []
    for part in cleaned.split(","):
        item = part.strip().strip("'\"")
        if item:
            items.append(item)
    return items


_RECOMMEND_RE = re.compile(r"\brecommend(?:ation|ed|s)?\b\s*:?\s*(.*)", re.I)


def _extract_recommendation(question: str) -> str | None:
    """Return only the recommendation part of a mayor question, or None.

    Takes the text after a "Recommend…:" marker up to the end of its sentence.
    Returns None when there is no marker, or when the result would just repeat
    the whole question (e.g. the question is only a recommendation line).
    """
    for qline in question.splitlines():
        m = _RECOMMEND_RE.search(qline)
        if not m:
            continue
        rest = m.group(1)
        end = re.search(r"[.!?](?=\s|$)", rest)
        if end:
            rest = rest[: end.end()]
        rest = rest.strip()
        if not rest or " ".join(rest.split()) == " ".join(question.split()):
            return None
        return rest
    return None


def parse_ticket_file(path: Path, state: str) -> dict[str, Any]:
    """Parse one markdown ticket file into structured metadata + sections."""
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        text = ""

    fm: dict[str, str] = {}
    body = text
    if text.startswith("---\n"):
        end = text.find("\n---\n", 4)
        if end != -1:
            fm_block = text[4:end]
            body = text[end + 5 :]
            for line in fm_block.splitlines():
                if ":" in line:
                    k, _, v = line.partition(":")
                    fm[k.strip()] = v.strip()

    # Split markdown sections by `## Heading`
    sections: dict[str, str] = {}
    current_sec = "_preamble"
    buf: list[str] = []
    for line in body.splitlines():
        if line.startswith("## "):
            sections[current_sec] = "\n".join(buf).strip()
            current_sec = line[3:].strip().lower()
            buf = []
        else:
            buf.append(line)
    sections[current_sec] = "\n".join(buf).strip()

    stem = path.stem
    raw_id = fm.get("id", "")
    fallback_id = stem[:4] if len(stem) >= 4 else stem
    tid = raw_id if _SAFE_ID_RE.match(raw_id) else fallback_id
    if not _SAFE_ID_RE.match(tid):
        tid = re.sub(r"[^A-Za-z0-9_-]", "", tid) or "0000"
    if tid.isdigit():
        tid = f"{int(tid):04d}"

    depends_raw = fm.get("depends_on", "")
    depends_on = [f"{int(m):04d}" for m in re.findall(r"\d+", depends_raw)]
    touches = parse_list_field(fm.get("touches", ""))

    # Parse work log lines
    worklog_text = sections.get("work log", "")
    worklog: list[dict[str, Any]] = []
    for match in _WORKLOG_RE.finditer(worklog_text):
        kind = match.group(1).strip()
        who = match.group(2).strip()
        date_str = (match.group(3) or "").strip()
        msg = match.group(4).strip()
        key = hashlib.sha1(
            f"{tid}|{kind}|{who}|{date_str}|{msg}".encode("utf-8")
        ).hexdigest()[:12]
        worklog.append(
            {
                "key": key,
                "kind": kind,
                "who": who,
                "date": date_str,
                "text": msg,
            }
        )

    # Parse thread entries
    thread_text = sections.get("thread", "")
    thread: list[dict[str, str]] = []
    cur: dict[str, str] | None = None
    for line in thread_text.splitlines():
        m = _THREAD_ENTRY_RE.match(line.strip())
        if m:
            if cur is not None:
                cur["text"] = cur["text"].strip()
                thread.append(cur)
            cur = {
                "who": m.group(1).strip(),
                "date": m.group(2).strip(),
                "text": m.group(3).strip(),
            }
        elif cur is not None:
            if line.strip() or cur["text"]:
                cur["text"] += "\n" + line
    if cur is not None:
        cur["text"] = cur["text"].strip()
        thread.append(cur)

    # Extract blocked prompt / recommendation / post-reply exchange for blocked cards
    question = None
    recommendation = None
    reply_followup: list[dict[str, str]] = []
    if state == "blocked":
        mayor_indices = [i for i, e in enumerate(thread) if e["who"].lower() == "mayor"]
        asked_indices = [
            i for i in mayor_indices if "asked milind" in thread[i]["text"].lower()
        ]
        focus_idx: int | None = (
            asked_indices[-1]
            if asked_indices
            else (
                mayor_indices[-1]
                if mayor_indices
                else (len(thread) - 1 if thread else None)
            )
        )
        if focus_idx is not None:
            focus_entry = thread[focus_idx]
            question = focus_entry["text"]
            recommendation = _extract_recommendation(question)

            # Use thread append order (index), not date strings, since manual agent
            # timestamps can drift slightly relative to factory.sh's system clock.
            milind_indices = [
                i for i, e in enumerate(thread) if e["who"].lower() == "milind"
            ]
            if milind_indices and milind_indices[-1] > focus_idx:
                last_m = milind_indices[-1]
                reply_followup.append(thread[last_m])
                for entry in thread[last_m + 1 :]:
                    if entry["who"].lower() == "milind":
                        continue
                    if entry["text"].strip().lower() == "claimed":
                        continue
                    reply_followup.append(entry)

    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0

    return {
        "id": tid,
        "slug": stem,
        "filename": path.name,
        "state": state,
        "title": fm.get("title") or stem,
        "class": fm.get("class", ""),
        "assignee": fm.get("assignee", ""),
        "depends_on": depends_on,
        "touches": touches,
        "filed_by": fm.get("filed_by", ""),
        "created": fm.get("created", ""),
        "spec": sections.get("spec", ""),
        "acceptance": sections.get("acceptance", ""),
        "worklog": worklog,
        "thread": thread,
        "question": question,
        "recommendation": recommendation,
        "reply_followup": reply_followup,
        "mtime": mtime,
    }


def touches_overlap(a_list: list[str], b_list: list[str]) -> bool:
    """Match factory.sh's overlap() logic: glob either way or directory prefix."""
    for a in a_list:
        for b in b_list:
            if (
                a == b
                or fnmatch.fnmatchcase(a, b)
                or fnmatch.fnmatchcase(b, a)
                or a.startswith(b.rstrip("/") + "/")
                or b.startswith(a.rstrip("/") + "/")
            ):
                return True
    return False


def format_tokens(n: float) -> str:
    if n < 1_000:
        return f"{int(n)}"
    if n < 1_000_000:
        return f"{n / 1_000:.0f}k"
    return f"{n / 1_000_000:.1f}M"


AGY_BRAIN_DIR = "~/.gemini/antigravity-cli/brain"
CLAUDE_PROJECTS_DIR = "~/.claude/projects"


def agy_transcript_for_log(log_path: str | None, brain_dir: str = AGY_BRAIN_DIR) -> str | None:
    if not log_path or not os.path.exists(log_path):
        return None
    try:
        content = Path(log_path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    m = re.search(r"Created conversation ([0-9a-f-]{36})", content)
    if not m:
        return None
    return os.path.join(
        os.path.expanduser(brain_dir), m.group(1), ".system_generated", "logs", "transcript.jsonl"
    )


# ---- Session transcripts (normalized for the Crew modal's Transcript tab) ----

TRANSCRIPT_SESSIONS = 10
TRANSCRIPT_MAX_ENTRIES = 400
TRANSCRIPT_MAX_BYTES = 600_000
TRANSCRIPT_TEXT_CHARS = 6000
TRANSCRIPT_TOOL_CHARS = 2000
_SAFE_SESSION_RE = re.compile(r"^[0-9A-Za-z-]{8,64}$")
_AGY_STAMP_RE = re.compile(r"^(?:Created At|Completed At): .*$\n?", re.MULTILINE)


def _clip(text: Any, limit: int) -> tuple[str, bool]:
    s = text if isinstance(text, str) else json.dumps(text, ensure_ascii=False)
    if len(s) <= limit:
        return s, False
    return s[:limit], True


def _tool_summary(args: dict[str, Any]) -> str:
    for key in (
        "description", "toolSummary", "command", "CommandLine", "file_path", "Path",
        "AbsolutePath", "TargetFile", "pattern", "Query", "url", "Url", "prompt", "skill", "query",
    ):
        v = args.get(key)
        if isinstance(v, str) and v.strip():
            return " ".join(v.split())[:160]
    if not args:
        return ""
    return " ".join(json.dumps(args, ensure_ascii=False).split())[:160]


def _tool_entry(ts: str | None, name: str, args: dict[str, Any]) -> dict[str, Any]:
    full, clipped = _clip(json.dumps(args, ensure_ascii=False, indent=1) if args else "", TRANSCRIPT_TOOL_CHARS)
    return {
        "kind": "tool",
        "ts": ts,
        "name": name or "?",
        "summary": _tool_summary(args),
        "input": full,
        "input_clipped": clipped,
        "output": None,
        "output_clipped": False,
        "is_error": False,
    }


def _set_tool_output(entry: dict[str, Any], output: str, is_error: bool) -> None:
    entry["output"], entry["output_clipped"] = _clip(output, TRANSCRIPT_TOOL_CHARS)
    entry["is_error"] = bool(is_error)


def _text_entry(kind: str, ts: str | None, text: str) -> dict[str, Any]:
    body, clipped = _clip(text, TRANSCRIPT_TEXT_CHARS)
    return {"kind": kind, "ts": ts, "text": body, "clipped": clipped}


def _iter_jsonl(path: str):
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if isinstance(d, dict):
                yield d


def _result_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for b in content:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text":
                parts.append(str(b.get("text", "")))
            elif b.get("type") == "image":
                parts.append("[image]")
        return "\n".join(parts)
    return "" if content is None else str(content)


def parse_claude_transcript(path: str) -> list[dict[str, Any]]:
    """Main-thread user/assistant turns from a Claude Code session file; metadata records are skipped."""
    entries: list[dict[str, Any]] = []
    tools: dict[str, dict[str, Any]] = {}
    for d in _iter_jsonl(path):
        kind = d.get("type")
        if kind not in ("user", "assistant") or d.get("isSidechain") or d.get("isMeta"):
            continue
        msg = d.get("message")
        if not isinstance(msg, dict):
            continue
        ts = d.get("timestamp")
        content = msg.get("content")
        if isinstance(content, str):
            if content.strip():
                entries.append(_text_entry(kind, ts, content))
            continue
        if not isinstance(content, list):
            continue
        for b in content:
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "text" and str(b.get("text", "")).strip():
                entries.append(_text_entry(kind, ts, str(b["text"])))
            elif bt == "tool_use":
                args = b.get("input") if isinstance(b.get("input"), dict) else {}
                e = _tool_entry(ts, str(b.get("name", "")), args)
                tools[str(b.get("id", ""))] = e
                entries.append(e)
            elif bt == "tool_result":
                out = _result_text(b.get("content"))
                e = tools.pop(str(b.get("tool_use_id", "")), None)
                if e is not None:
                    _set_tool_output(e, out, bool(b.get("is_error")))
                else:
                    entries.append(_text_entry("result", ts, out))
    return entries


def _agy_args(raw: Any) -> dict[str, Any]:
    """agy records each tool arg as a JSON-encoded string; decode where possible."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    for k, v in raw.items():
        if isinstance(v, str):
            try:
                out[k] = json.loads(v)
                continue
            except ValueError:
                pass
        out[k] = v
    return out


def parse_agy_transcript(path: str) -> list[dict[str, Any]]:
    """Antigravity steps: planner text/thinking, tool calls paired in order with GENERIC results."""
    entries: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []
    for d in _iter_jsonl(path):
        kind = d.get("type")
        ts = d.get("created_at")
        if kind == "USER_INPUT":
            entries.append(_text_entry("user", ts, str(d.get("content", ""))))
        elif kind == "SYSTEM_MESSAGE":
            entries.append(_text_entry("system", ts, str(d.get("content", ""))))
        elif kind == "PLANNER_RESPONSE":
            if isinstance(d.get("thinking"), str) and d["thinking"].strip():
                entries.append(_text_entry("thinking", ts, d["thinking"]))
            if isinstance(d.get("content"), str) and d["content"].strip():
                entries.append(_text_entry("assistant", ts, d["content"]))
            calls = d.get("tool_calls")
            for c in calls if isinstance(calls, list) else []:
                if not isinstance(c, dict):
                    continue
                e = _tool_entry(ts, str(c.get("name", "")), _agy_args(c.get("args")))
                pending.append(e)
                entries.append(e)
        elif kind == "GENERIC":
            out = _AGY_STAMP_RE.sub("", str(d.get("content", ""))).strip()
            is_error = d.get("status") == "ERROR" or bool(d.get("error"))
            if pending:
                _set_tool_output(pending.pop(0), out, is_error)
            elif out:
                entries.append(_text_entry("result", ts, out))
    return entries


def bound_transcript(entries: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    """Keep the most recent entries within TRANSCRIPT_MAX_ENTRIES / _BYTES; return (kept, omitted)."""
    kept: list[dict[str, Any]] = []
    total = 0
    for e in reversed(entries):
        size = len(json.dumps(e, ensure_ascii=False))
        if len(kept) >= TRANSCRIPT_MAX_ENTRIES or (kept and total + size > TRANSCRIPT_MAX_BYTES):
            break
        kept.append(e)
        total += size
    kept.reverse()
    return kept, len(entries) - len(kept)


class FactoryMonitor:
    """Reads factory state with lightweight TTL caches for slow probes (gh, transcripts)."""

    def __init__(self, repo_root: Path) -> None:
        self.paths = FactoryPaths.from_repo(repo_root)
        self._lock = threading.Lock()
        self._gh_cache: dict[str, Any] = {"fetched_at": 0.0, "data": None}
        self._gh_refreshing = False
        self._analytics_cache: dict[str, Any] = {"fetched_at": 0.0, "mtime": 0.0, "data": None}
        self._diff_cache: dict[str, tuple[float, str]] = {}
        self.claude_projects_dir = Path(os.path.expanduser(CLAUDE_PROJECTS_DIR))
        self.agy_brain_dir = Path(os.path.expanduser(AGY_BRAIN_DIR))

    # ---- Crew & tmux ----

    def read_pool(self) -> list[dict[str, Any]]:
        mayor_runner = os.environ.get("FACTORY_MAYOR_RUNNER", "claude")
        mayor_model = os.environ.get("FACTORY_MAYOR_MODEL", "opus")
        crew: list[dict[str, Any]] = [
            {
                "name": "mayor",
                "class": "opus",
                "runner": mayor_runner,
                "model": mayor_model,
                "port": None,
                "is_mayor": True,
            }
        ]
        if self.paths.pool_file.is_file():
            for raw in self.paths.pool_file.read_text(encoding="utf-8", errors="replace").splitlines():
                line = raw.strip()
                if not line or line.startswith("#"):
                    continue
                parts = line.split()
                if len(parts) < 4:
                    continue
                crew.append(
                    {
                        "name": parts[0],
                        "class": parts[1],
                        "runner": parts[2],
                        "model": parts[3],
                        "port": int(parts[4]) if len(parts) > 4 and parts[4].isdigit() else None,
                        "is_mayor": False,
                    }
                )
        return crew

    def allowed_pane_names(self) -> set[str]:
        return {"watchdog"} | {m["name"] for m in self.read_pool()}

    def live_tmux_windows(self) -> set[str]:
        res = _run(["tmux", "list-windows", "-t", TMUX_SESSION, "-F", "#W"], timeout=3.0)
        if res.returncode != 0:
            return set()
        return {line.strip() for line in res.stdout.splitlines() if line.strip()}

    def read_notes(self, name: str) -> tuple[str | None, float | None]:
        notes_path = self.paths.workers_dir / name / "notes.md"
        if not notes_path.is_file():
            return None, None
        try:
            return notes_path.read_text(encoding="utf-8", errors="replace"), notes_path.stat().st_mtime
        except OSError:
            return None, None

    def capture_pane(self, name: str) -> dict[str, Any]:
        """Strictly read-only capture of a crew member's tmux pane, or notes.md fallback."""
        if name not in self.allowed_pane_names():
            raise ValueError(f"unknown crew seat: {name}")

        live = self.live_tmux_windows()
        notes_text, notes_mtime = self.read_notes(name)
        notes_updated = (
            datetime.fromtimestamp(notes_mtime).astimezone().isoformat(timespec="seconds")
            if notes_mtime
            else None
        )

        if name not in live:
            return {
                "name": name,
                "alive": False,
                "html": "",
                "hash": f"asleep:{notes_mtime or 0}",
                "notes_md": notes_text or "",
                "notes_updated_at": notes_updated,
            }

        res = _run(
            ["tmux", "capture-pane", "-p", "-e", "-t", f"{TMUX_SESSION}:{name}", "-S", "-150"],
            timeout=3.0,
        )
        if res.returncode != 0:
            return {
                "name": name,
                "alive": False,
                "html": "",
                "hash": f"err:{notes_mtime or 0}",
                "notes_md": notes_text or "",
                "notes_updated_at": notes_updated,
            }

        raw = res.stdout.rstrip("\n")
        digest = hashlib.sha1(raw.encode("utf-8", errors="replace")).hexdigest()
        return {
            "name": name,
            "alive": True,
            "html": ansi_to_html(raw),
            "hash": digest,
            "notes_md": notes_text or "",
            "notes_updated_at": notes_updated,
        }

    # ---- Events, Transcripts & Scorecard ----

    def read_events(self) -> tuple[list[dict[str, Any]], float]:
        ev_path = self.paths.history_dir / "events.jsonl"
        if not ev_path.is_file():
            return [], 0.0
        try:
            mtime = ev_path.stat().st_mtime
            events = []
            with ev_path.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        events.append(json.loads(line))
                    except ValueError:
                        continue
            return events, mtime
        except OSError:
            return [], 0.0

    def transcript_age_minutes(self, name: str, last_spawn: dict[str, dict[str, Any]]) -> int | None:
        e = last_spawn.get(name)
        if not e:
            return None
        now_ts = time.time()
        tr = e.get("transcript") or agy_transcript_for_log(e.get("log"))
        log = e.get("log")
        if tr and os.path.isfile(tr):
            try:
                return max(0, int((now_ts - os.path.getmtime(tr)) / 60))
            except OSError:
                pass
        if log and os.path.isfile(log):
            try:
                return max(0, int((now_ts - os.path.getmtime(log)) / 60))
            except OSError:
                pass
        ts_str = e.get("ts")
        if ts_str:
            try:
                dt = datetime.fromisoformat(ts_str)
                return max(0, int((now_ts - dt.timestamp()) / 60))
            except ValueError:
                pass
        return None

    def seat_sessions(self, seat: str) -> list[dict[str, Any]]:
        """The seat's recent spawns, newest first, each with the tickets it claimed or moved."""
        events, _ = self.read_events()
        spawns: list[tuple[int, dict[str, Any]]] = []
        seen: set[str] = set()
        for i, e in enumerate(events):
            if e.get("event") != "spawned" or e.get("worker") != seat:
                continue
            sid = str(e.get("session") or "")
            if not _SAFE_SESSION_RE.match(sid) or sid in seen:
                continue
            seen.add(sid)
            spawns.append((i, e))
        out: list[dict[str, Any]] = []
        for n, (i, e) in enumerate(spawns):
            end = spawns[n + 1][0] if n + 1 < len(spawns) else len(events)
            tickets: list[str] = []
            for ev in events[i + 1 : end]:
                t = str(ev.get("ticket") or "")
                if t and seat in (ev.get("actor"), ev.get("worker")) and t not in tickets:
                    tickets.append(t)
            out.append(
                {
                    "session": e["session"],
                    "ts": e.get("ts"),
                    "model": e.get("model"),
                    "runner": e.get("runner") or ("agy" if e.get("log") and not e.get("transcript") else "claude"),
                    "tickets": tickets[:12],
                    "_event": e,
                }
            )
        out.reverse()
        return out[:TRANSCRIPT_SESSIONS]

    def _session_transcript_path(self, e: dict[str, Any]) -> tuple[str | None, str]:
        """Resolve a spawned event's transcript, refusing anything outside the expected roots."""

        def inside(p: str | None, root: Path) -> str | None:
            if not p:
                return None
            try:
                rp = Path(p).resolve()
                return str(rp) if rp.is_relative_to(root.resolve()) and rp.suffix == ".jsonl" else None
            except (OSError, ValueError):
                return None

        if e.get("transcript"):
            return inside(str(e["transcript"]), self.claude_projects_dir), "claude"
        log = e.get("log")
        if not log:
            return None, "claude"
        try:
            log_ok = Path(str(log)).resolve().is_relative_to(self.paths.workers_dir.resolve())
        except (OSError, ValueError):
            log_ok = False
        if not log_ok:
            return None, "agy"
        return inside(agy_transcript_for_log(str(log), str(self.agy_brain_dir)), self.agy_brain_dir), "agy"

    def read_transcript(self, seat: str, session: str | None = None) -> dict[str, Any]:
        """Normalized transcript for one of a seat's recent sessions (default: latest).

        Raises ValueError for an unknown seat, or a session that isn't one of the seat's recent spawns.
        """
        if seat not in {m["name"] for m in self.read_pool()}:
            raise ValueError(f"unknown crew seat: {seat}")
        sessions = self.seat_sessions(seat)
        chosen = sessions[0] if sessions and not session else None
        if session:
            chosen = next((s for s in sessions if s["session"] == session), None)
            if chosen is None:
                raise ValueError(f"unknown session for {seat}: {session}")
        entries: list[dict[str, Any]] = []
        omitted = 0
        error: str | None = None
        if chosen is not None:
            path, fmt = self._session_transcript_path(chosen["_event"])
            if not path or not os.path.isfile(path):
                error = "No transcript file for this session."
            else:
                try:
                    raw = parse_agy_transcript(path) if fmt == "agy" else parse_claude_transcript(path)
                    entries, omitted = bound_transcript(raw)
                except OSError as exc:
                    error = f"Could not read transcript: {exc.strerror or exc}"
        public = [{k: v for k, v in s.items() if k != "_event"} for s in sessions]
        return {
            "seat": seat,
            "sessions": public,
            "session": chosen["session"] if chosen else None,
            "entries": entries,
            "omitted": omitted,
            "error": error,
        }

    def read_quota(self) -> dict[str, Any]:
        usage_path = self.paths.workers_dir / "usage.json"
        now = datetime.now().astimezone()
        if not usage_path.is_file():
            return {"available": False, "windows": [], "age_min": None}
        try:
            payload = json.loads(usage_path.read_text(encoding="utf-8", errors="replace"))
            age_min = max(0, int((now.timestamp() - usage_path.stat().st_mtime) / 60))
        except (OSError, ValueError):
            return {"available": False, "windows": [], "age_min": None}

        rl = payload.get("rate_limits") or {}
        windows: list[dict[str, Any]] = []
        for key, label in (("five_hour", "5h"), ("seven_day", "7d")):
            w = rl.get(key)
            if not isinstance(w, dict):
                continue
            resets_at = w.get("resets_at", 0)
            if resets_at < now.timestamp():
                windows.append(
                    {
                        "key": key,
                        "label": label,
                        "used_pct": 0.0,
                        "reset": True,
                        "resets_label": "reset",
                    }
                )
            else:
                resets_dt = datetime.fromtimestamp(resets_at).astimezone()
                when = (
                    resets_dt.strftime("%H:%M")
                    if resets_dt.date() == now.date()
                    else resets_dt.strftime("%a %H:%M")
                )
                windows.append(
                    {
                        "key": key,
                        "label": label,
                        "used_pct": round(float(w.get("used_percentage", 0)), 1),
                        "reset": False,
                        "resets_label": when,
                    }
                )
        return {
            "available": bool(windows),
            "windows": windows,
            "age_min": age_min,
            "model": (payload.get("model") or {}).get("display_name"),
        }

    def _compute_analytics(self, events: list[dict[str, Any]], all_tickets: list[dict[str, Any]]) -> dict[str, Any]:
        """Compute report.py scorecard + token burn (today & last 1h)."""
        model_of: dict[str, str] = {}
        stats: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        claim_at: dict[tuple[str | None, str], str] = {}
        claim_class: dict[tuple[str | None, str], str | None] = {}
        durations: dict[str, list[float]] = defaultdict(list)
        submitted_by: dict[str | None, str] = {}
        bounces: dict[str | None, int] = defaultdict(int)
        merged_meta: dict[str, dict[str, Any]] = {}
        active_claims: dict[str, str] = {}  # ticket_id -> claimed_at ts

        for e in events:
            t, kind = e.get("ticket"), e.get("event")
            if kind == "spawned":
                w = e.get("worker", "")
                if w:
                    model_of[w] = e.get("model", "?")
                    stats[w]["spawns"] += 1
            elif kind == "claimed":
                w = e.get("worker", "")
                if w:
                    stats[w]["claims"] += 1
                    claim_at[(t, w)] = e["ts"]
                    claim_class[(t, w)] = e.get("class")
                if t:
                    active_claims[t] = e["ts"]
            elif kind == "moved":
                who, frm, to = e.get("assignee", ""), e.get("from"), e.get("to")
                if frm == "doing" and to == "review" and who:
                    stats[who]["reviews"] += 1
                    submitted_by[t] = who
                    if (t, who) in claim_at:
                        try:
                            a = datetime.fromisoformat(claim_at.pop((t, who)))
                            durations[who].append(
                                (datetime.fromisoformat(e["ts"]) - a).total_seconds() / 60
                            )
                        except ValueError:
                            pass
                elif frm == "review" and to == "ready" and t in submitted_by:
                    stats[submitted_by[t]]["bounced"] += 1
                    bounces[t] += 1
                elif frm == "doing" and to == "blocked" and who:
                    stats[who]["blocked"] += 1
                elif frm == "doing" and to == "ready" and who and e.get("actor") != who:
                    stats[who]["reclaimed"] += 1
                elif (
                    frm == "doing"
                    and to == "ready"
                    and who
                    and e.get("class") != claim_class.get((t, who))
                ):
                    stats[who]["escalated"] += 1
            elif kind == "merge_failed" and t in submitted_by:
                stats[submitted_by[t]]["merge_failed"] += 1
            elif kind == "merged":
                if t:
                    merged_meta[t] = {
                        "sha": e.get("sha", ""),
                        "commits": int(e.get("commits") or 0),
                        "lines": int(e.get("lines") or 0),
                        "ts": e.get("ts", ""),
                    }
                if t in submitted_by:
                    w = submitted_by[t]
                    stats[w]["merged"] += 1
                    stats[w]["merged_first_try"] += int(bounces[t] == 0)
                    stats[w]["lines"] += int(e.get("lines") or 0)

        # Work log counts per worker from ticket files
        wl_counts: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        for ticket in all_tickets:
            for item in ticket["worklog"]:
                wl_counts[item["who"]][item["kind"]] += 1

        # Token usage from transcripts (report.py logic)
        now = datetime.now().astimezone()
        today = now.date().isoformat()
        hour_ago = (now - timedelta(hours=1)).isoformat(timespec="seconds")
        by_worker_tok: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
        by_model_tok: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
        by_day_tok: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
        last_hour_tok: dict[str, float] = defaultdict(float)

        def record_usage(w: str, model: str, ts: str, u: dict[str, Any]) -> None:
            for c in TOK_FIELDS:
                v = float(u.get(c) or 0)
                by_worker_tok[w][c] += v
                by_model_tok[model][c] += v
                by_day_tok[ts[:10]][c] += v
                if ts >= hour_ago:
                    last_hour_tok[c] += v

        for e in events:
            if e.get("event") != "spawned":
                continue
            w = e.get("worker", "")
            model = e.get("model") or model_of.get(w, "?")
            tr = e.get("transcript") or agy_transcript_for_log(e.get("log"))
            if not tr:
                continue
            files = [tr]
            if tr.endswith(".jsonl") and not tr.endswith("transcript.jsonl"):
                files += glob.glob(os.path.join(tr[:-6], "**", "*.jsonl"), recursive=True)
            seen: set[Any] = set()
            for f in files:
                if not os.path.isfile(f):
                    continue
                try:
                    with open(f, "r", encoding="utf-8", errors="replace") as fh:
                        for line in fh:
                            try:
                                d = json.loads(line)
                            except ValueError:
                                continue
                            m = d.get("message")
                            if isinstance(m, dict) and m.get("usage"):
                                mid = m.get("id")
                                if mid in seen:
                                    continue
                                seen.add(mid)
                                ts_raw = d.get("timestamp", "")
                                if not ts_raw:
                                    continue
                                try:
                                    ts = (
                                        datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                                        .astimezone()
                                        .isoformat(timespec="seconds")
                                    )
                                except ValueError:
                                    continue
                                record_usage(w, model, ts, m["usage"])
                                continue
                            if d.get("type") == "PLANNER_RESPONSE" and (
                                "input_tokens" in d or "output_tokens" in d
                            ):
                                sid = ("agy", d.get("step_index"))
                                if sid in seen:
                                    continue
                                seen.add(sid)
                                ts_raw = d.get("created_at", "")
                                if not ts_raw:
                                    continue
                                try:
                                    ts = (
                                        datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                                        .astimezone()
                                        .isoformat(timespec="seconds")
                                    )
                                except ValueError:
                                    continue
                                record_usage(
                                    w,
                                    model,
                                    ts,
                                    {
                                        "input_tokens": d.get("input_tokens") or 0,
                                        "cache_creation_input_tokens": 0,
                                        "cache_read_input_tokens": d.get("cache_read_tokens") or 0,
                                        "output_tokens": d.get("output_tokens") or 0,
                                    },
                                )
                except OSError:
                    continue

        workers_list = sorted(w for w in stats if w in model_of or stats[w]["claims"])
        cols = (
            "spawns",
            "claims",
            "reviews",
            "merged",
            "merged_first_try",
            "bounced",
            "merge_failed",
            "escalated",
            "blocked",
            "reclaimed",
            "lines",
        )

        def build_row(name: str, model: str, s: dict[str, int], d: list[float], tok: dict[str, float]) -> dict[str, Any]:
            row: dict[str, Any] = {
                "name": name,
                "model": model,
                "median_min": round(statistics.median(d)) if d else None,
                "first_try_pct": round(100 * s["merged_first_try"] / s["merged"]) if s["merged"] else None,
                "worklog": {k: wl_counts[name][k] for k in WORKLOG_KINDS},
                "tokens": {
                    "output": int(tok.get("output_tokens", 0)),
                    "output_fmt": format_tokens(tok.get("output_tokens", 0)),
                    "cache_read": int(tok.get("cache_read_input_tokens", 0)),
                    "cache_read_fmt": format_tokens(tok.get("cache_read_input_tokens", 0)),
                    "input": int(tok.get("input_tokens", 0)),
                },
            }
            for c in cols:
                row[c] = s[c]
            return row

        by_worker_rows = [
            build_row(w, model_of.get(w, "?"), stats[w], durations[w], by_worker_tok[w])
            for w in workers_list
        ]

        by_model_stats: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        by_model_d: dict[str, list[float]] = defaultdict(list)
        for w in workers_list:
            m = model_of.get(w, "?")
            for c in cols:
                by_model_stats[m][c] += stats[w][c]
            by_model_d[m] += durations[w]

        by_model_rows = [
            build_row(m, m, by_model_stats[m], by_model_d[m], by_model_tok[m])
            for m in sorted(by_model_stats)
        ]

        today_tok = by_day_tok.get(today, {})
        burn = {
            "today_output": int(today_tok.get("output_tokens", 0)),
            "today_output_fmt": format_tokens(today_tok.get("output_tokens", 0)),
            "today_cache_read": int(today_tok.get("cache_read_input_tokens", 0)),
            "today_cache_read_fmt": format_tokens(today_tok.get("cache_read_input_tokens", 0)),
            "last_hour_output": int(last_hour_tok.get("output_tokens", 0)),
            "last_hour_output_fmt": format_tokens(last_hour_tok.get("output_tokens", 0)),
        }

        return {
            "burn": burn,
            "scorecard": {
                "by_worker": by_worker_rows,
                "by_model": by_model_rows,
                "event_count": len(events),
            },
            "merged_meta": merged_meta,
            "active_claims": active_claims,
        }

    def get_analytics(self, events: list[dict[str, Any]], events_mtime: float, all_tickets: list[dict[str, Any]]) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            cached = self._analytics_cache
            if (
                cached["data"] is not None
                and cached["mtime"] == events_mtime
                and (now - cached["fetched_at"]) < 30.0
            ):
                return cached["data"]
        data = self._compute_analytics(events, all_tickets)
        with self._lock:
            self._analytics_cache = {"fetched_at": now, "mtime": events_mtime, "data": data}
        return data

    # ---- Cached GitHub deploy status ----

    def _fetch_gh_runs(self) -> dict[str, Any]:
        res = _run(
            [
                "gh",
                "run",
                "list",
                "--branch",
                "main",
                "--limit",
                "5",
                "--json",
                "databaseId,status,conclusion,headSha,displayTitle,createdAt,updatedAt,url,workflowName",
            ],
            cwd=self.paths.repo_root,
            timeout=8.0,
        )
        now_iso = datetime.now().astimezone().isoformat(timespec="seconds")
        if res.returncode != 0:
            return {
                "ok": False,
                "error": (res.stderr or res.stdout or "gh run list failed").strip()[:160],
                "runs": [],
                "latest": None,
                "fetched_at": now_iso,
            }
        try:
            runs = json.loads(res.stdout or "[]")
        except ValueError:
            runs = []
        latest = runs[0] if runs else None
        return {
            "ok": True,
            "error": None,
            "runs": runs,
            "latest": latest,
            "fetched_at": now_iso,
        }

    def get_deploy_status(self, *, force: bool = False) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            cached = self._gh_cache["data"]
            age = now - self._gh_cache["fetched_at"]
            if cached is not None and not force and age < 45.0:
                return cached
            if cached is not None and not force and not self._gh_refreshing:
                # Stale-while-revalidate in background thread so UI never blocks
                self._gh_refreshing = True
                threading.Thread(target=self._bg_refresh_gh, daemon=True).start()
                return cached
            if cached is None and not force:
                # First request: trigger async refresh and return pending state quickly
                if not self._gh_refreshing:
                    self._gh_refreshing = True
                    threading.Thread(target=self._bg_refresh_gh, daemon=True).start()
                return {
                    "ok": True,
                    "pending": True,
                    "error": None,
                    "runs": [],
                    "latest": None,
                    "fetched_at": None,
                }

        fresh = self._fetch_gh_runs()
        with self._lock:
            self._gh_cache = {"fetched_at": time.time(), "data": fresh}
            self._gh_refreshing = False
        return fresh

    def _bg_refresh_gh(self) -> None:
        fresh = self._fetch_gh_runs()
        with self._lock:
            self._gh_cache = {"fetched_at": time.time(), "data": fresh}
            self._gh_refreshing = False

    def prime_caches(self) -> None:
        """Warm slow caches (gh deploy runs + transcript analytics) in background on startup."""
        def _warm() -> None:
            try:
                self._bg_refresh_gh()
                self.overview()
            except Exception:
                pass
        threading.Thread(target=_warm, daemon=True).start()

    # ---- Review helpers (git diff --stat & merge-<id>.out) ----

    def review_diff_stat(self, ticket_id: str) -> str | None:
        now = time.time()
        cached = self._diff_cache.get(ticket_id)
        if cached and (now - cached[0]) < 15.0:
            return cached[1] or None
        branch = f"t/{ticket_id}"
        check = _run(
            ["git", "-C", str(self.paths.repo_root), "rev-parse", "-q", "--verify", branch],
            timeout=3.0,
        )
        if check.returncode != 0:
            self._diff_cache[ticket_id] = (now, "")
            return None
        diff = _run(
            ["git", "-C", str(self.paths.repo_root), "diff", "--stat", f"main...{branch}"],
            timeout=4.0,
        )
        out = diff.stdout.strip() if diff.returncode == 0 else ""
        self._diff_cache[ticket_id] = (now, out)
        return out or None

    def read_merge_output(self, ticket_id: str) -> str | None:
        p = self.paths.workers_dir / f"merge-{ticket_id}.out"
        if not p.is_file():
            return None
        try:
            lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
            return "\n".join(lines[-120:])
        except OSError:
            return None

    # ---- Screenshots ----

    def list_shots(self, ticket_id: str) -> list[dict[str, Any]]:
        d = self.paths.shots_dir / ticket_id
        if not d.is_dir():
            return []
        shots: list[dict[str, Any]] = []
        try:
            entries = sorted(d.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return []
        for p in entries:
            if p.is_file() and _SAFE_SHOT_FILE_RE.match(p.name):
                shots.append(
                    {
                        "name": p.name,
                        "label": p.stem.replace("-", " ").replace("_", " "),
                        "url": f"./api/shots/{ticket_id}/{p.name}",
                    }
                )
        return shots

    def resolve_shot_path(self, ticket_id: str, filename: str) -> Path | None:
        if not re.match(r"^[A-Za-z0-9_-]{1,40}$", ticket_id):
            return None
        if not _SAFE_SHOT_FILE_RE.match(filename):
            return None
        root = self.paths.shots_dir.resolve()
        candidate = (root / ticket_id / filename).resolve()
        try:
            if not candidate.is_relative_to(root):
                return None
        except ValueError:
            return None
        if not candidate.is_file():
            return None
        return candidate

    # ---- Main overview payload ----

    def overview(self) -> dict[str, Any]:
        # 1. Load all tickets across states
        tickets_by_state: dict[str, list[dict[str, Any]]] = {s: [] for s in STATES}
        all_tickets: list[dict[str, Any]] = []
        for state in STATES:
            sdir = self.paths.tickets_dir / state
            if not sdir.is_dir():
                continue
            for p in sorted(sdir.glob("*.md")):
                t = parse_ticket_file(p, state)
                tickets_by_state[state].append(t)
                all_tickets.append(t)

        done_ids = {t["id"] for t in tickets_by_state["done"]}
        active_for_overlap = tickets_by_state["doing"] + tickets_by_state["review"]

        # 2. Load events & analytics
        events, events_mtime = self.read_events()
        analytics = self.get_analytics(events, events_mtime, all_tickets)
        merged_meta = analytics["merged_meta"]
        active_claims = analytics["active_claims"]

        last_spawn: dict[str, dict[str, Any]] = {}
        for e in events:
            if e.get("event") == "spawned" and e.get("worker"):
                last_spawn[e["worker"]] = e

        # 3. Enrich tickets per state
        now_ts = time.time()
        for t in tickets_by_state["ready"]:
            waiting_on = [d for d in t["depends_on"] if d not in done_ids]
            overlaps = [
                other["id"]
                for other in active_for_overlap
                if touches_overlap(t["touches"], other["touches"])
            ]
            t["waiting_on"] = waiting_on
            t["overlaps"] = overlaps
            t["claimable"] = (not waiting_on) and (not overlaps)

        for t in tickets_by_state["doing"]:
            claimed_ts = active_claims.get(t["id"])
            t["claimed_at"] = claimed_ts
            if claimed_ts:
                try:
                    elapsed = max(
                        0, int((now_ts - datetime.fromisoformat(claimed_ts).timestamp()) / 60)
                    )
                    t["elapsed_min"] = elapsed
                except ValueError:
                    t["elapsed_min"] = None
            else:
                t["elapsed_min"] = None
            t["shots"] = self.list_shots(t["id"])

        for t in tickets_by_state["review"]:
            t["diff_stat"] = self.review_diff_stat(t["id"])
            t["merge_out"] = self.read_merge_output(t["id"])
            t["shots"] = self.list_shots(t["id"])

        for t in tickets_by_state["done"]:
            mm = merged_meta.get(t["id"]) or {}
            t["merged_sha"] = mm.get("sha", "")
            t["merged_commits"] = mm.get("commits", 0)
            t["merged_lines"] = mm.get("lines", 0)
            t["merged_at"] = mm.get("ts", "")
            t["shots"] = self.list_shots(t["id"])

        # Sort done newest first (by merged_at desc, then id desc)
        tickets_by_state["done"].sort(
            key=lambda x: (x.get("merged_at") or "", x["id"]), reverse=True
        )

        # 4. Crew Rolodex
        live = self.live_tmux_windows()
        watchdog_up = "watchdog" in live
        doing_by_assignee = {
            t["assignee"]: t for t in tickets_by_state["doing"] if t.get("assignee")
        }
        mayor_has_work = bool(tickets_by_state["inbox"] or tickets_by_state["review"])

        crew_cards: list[dict[str, Any]] = []
        stale_names: list[str] = []
        for member in self.read_pool():
            name = member["name"]
            awake = name in live
            age_min = self.transcript_age_minutes(name, last_spawn)
            holding = doing_by_assignee.get(name)
            if member["is_mayor"]:
                stale_eligible = mayor_has_work
                active_ticket = (
                    {
                        "id": "queue",
                        "title": f"{len(tickets_by_state['inbox'])} inbox · {len(tickets_by_state['review'])} review",
                    }
                    if mayor_has_work
                    else None
                )
            else:
                # Workers sleep as soon as there is nothing to claim, so any awake worker
                # silent for STALE_MIN is hung (at startup, mid-ticket, or idling at prompt).
                stale_eligible = True
                active_ticket = (
                    {"id": holding["id"], "title": holding["title"]} if holding else None
                )

            stale = bool(awake and stale_eligible and age_min is not None and age_min >= STALE_MIN)
            if stale:
                stale_names.append(name)

            notes_text, notes_mtime = self.read_notes(name)
            crew_cards.append(
                {
                    **member,
                    "status": "stale" if stale else ("awake" if awake else "asleep"),
                    "awake": awake,
                    "stale": stale,
                    "age_min": age_min,
                    "active_ticket": active_ticket,
                    "has_notes": bool(notes_text and notes_text.strip()),
                    "notes_updated_min": (
                        max(0, int((now_ts - notes_mtime) / 60)) if notes_mtime else None
                    ),
                }
            )

        # 5. Screenshot gallery (all review/ with shots + recent 12 done/ with shots)
        gallery: list[dict[str, Any]] = []
        for t in tickets_by_state["review"]:
            if t.get("shots"):
                gallery.append(
                    {
                        "ticket_id": t["id"],
                        "title": t["title"],
                        "state": "review",
                        "assignee": t.get("assignee", ""),
                        "shots": t["shots"],
                    }
                )
        done_with_shots = [t for t in tickets_by_state["done"] if t.get("shots")][:12]
        for t in done_with_shots:
            gallery.append(
                {
                    "ticket_id": t["id"],
                    "title": t["title"],
                    "state": "done",
                    "assignee": t.get("assignee", ""),
                    "merged_sha": t.get("merged_sha", ""),
                    "shots": t["shots"],
                }
            )

        # 6. Work log digest across all tickets, newest first
        digest: list[dict[str, Any]] = []
        for t in all_tickets:
            for item in t["worklog"]:
                digest.append(
                    {
                        **item,
                        "ticket_id": t["id"],
                        "ticket_title": t["title"],
                        "ticket_state": t["state"],
                    }
                )
        digest.sort(key=lambda x: (x.get("date") or "", x["ticket_id"]), reverse=True)

        # 7. Castellan alerts
        alerts: list[dict[str, str]] = []
        if not watchdog_up:
            alerts.append({"level": "danger", "text": "Watchdog DOWN"})
        if tickets_by_state["blocked"]:
            n = len(tickets_by_state["blocked"])
            alerts.append(
                {
                    "level": "warn",
                    "text": f"{n} blocked ticket{'s' if n != 1 else ''} awaiting Milind",
                }
            )
        if stale_names:
            alerts.append(
                {
                    "level": "danger",
                    "text": f"STALE: {', '.join(stale_names)}",
                }
            )

        return {
            "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
            "castellan": {
                "watchdog_up": watchdog_up,
                "alerts": alerts,
                "stale_workers": stale_names,
                "blocked_count": len(tickets_by_state["blocked"]),
                "deploy": self.get_deploy_status(),
                "quota": self.read_quota(),
                "burn": analytics["burn"],
            },
            "crew": crew_cards,
            "counts": {s: len(tickets_by_state[s]) for s in STATES},
            "tickets": tickets_by_state,
            "gallery": gallery,
            "worklog_digest": digest[:150],
            "scorecard": analytics["scorecard"],
        }

    # ---- Scoped write actions (strictly via factory/factory.sh) ----

    def _cli_env(self) -> dict[str, str]:
        env = dict(os.environ)
        env["FACTORY_ACTOR"] = "milind"
        return env

    def reply_blocked_ticket(self, ticket_id: str, reply: str) -> dict[str, Any]:
        if not _SAFE_ID_RE.match(ticket_id):
            raise ValueError("Invalid ticket id")
        norm_id = f"{int(ticket_id):04d}"
        cleaned_reply = reply.strip()
        if not cleaned_reply:
            raise ValueError("Reply cannot be empty")
        if len(cleaned_reply) > 4000:
            raise ValueError("Reply exceeds 4000 characters")

        # Verify ticket is currently in blocked/
        matches = list((self.paths.tickets_dir / "blocked").glob(f"{norm_id}-*.md"))
        if not matches:
            raise FileNotFoundError(f"Ticket {norm_id} is not in blocked/")

        res = _run(
            [str(self.paths.cli_path), "move", norm_id, "ready", cleaned_reply],
            cwd=self.paths.repo_root,
            env=self._cli_env(),
            timeout=15.0,
        )
        if res.returncode != 0:
            raise RuntimeError((res.stderr or res.stdout or "factory.sh move failed").strip())

        return {"ok": True, "ticket_id": norm_id, "state": "ready"}

    def create_idea_ticket(self, title: str, body: str) -> dict[str, Any]:
        cleaned_title = " ".join(title.strip().split())
        if not cleaned_title:
            raise ValueError("Title cannot be empty")
        if len(cleaned_title) > 200:
            raise ValueError("Title exceeds 200 characters")
        cleaned_body = body.strip()
        if len(cleaned_body) > 10_000:
            raise ValueError("Details exceed 10,000 characters")

        # 1. Create ticket in draft/
        res_new = _run(
            [str(self.paths.cli_path), "new", cleaned_title],
            cwd=self.paths.repo_root,
            env=self._cli_env(),
            timeout=15.0,
        )
        if res_new.returncode != 0:
            raise RuntimeError((res_new.stderr or res_new.stdout or "factory.sh new failed").strip())

        created_path = Path(res_new.stdout.strip().splitlines()[-1].strip())
        if not created_path.is_file():
            raise RuntimeError(f"Expected created ticket at {created_path}")

        norm_id = created_path.stem[:4]

        # 2. Insert body under ## Spec atomically before moving to inbox
        if cleaned_body:
            content = created_path.read_text(encoding="utf-8")
            marker = "## Spec\n"
            if marker in content:
                updated = content.replace(marker, f"## Spec\n\n{cleaned_body}\n", 1)
            else:
                updated = content + f"\n\n{cleaned_body}\n"
            tmp = created_path.with_suffix(".md.tmp")
            tmp.write_text(updated, encoding="utf-8")
            os.replace(tmp, created_path)

        # 3. Move to inbox (wakes mayor)
        res_move = _run(
            [str(self.paths.cli_path), "move", norm_id, "inbox"],
            cwd=self.paths.repo_root,
            env=self._cli_env(),
            timeout=15.0,
        )
        if res_move.returncode != 0:
            raise RuntimeError((res_move.stderr or res_move.stdout or "factory.sh move inbox failed").strip())

        return {"ok": True, "ticket_id": norm_id, "title": cleaned_title, "state": "inbox"}
