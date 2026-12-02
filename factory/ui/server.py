#!/usr/bin/env python3
"""Wheelhouse Lite: lightweight single-process web UI for the twenty-questions software factory.

Zero third-party dependencies. Reads `factory/state/` directly and runs scoped
mutations via `factory/factory.sh` (as `FACTORY_ACTOR=milind`).
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import signal
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

# Ensure sibling modules (`ansi`, `data`) resolve regardless of working directory.
UI_DIR = Path(__file__).resolve().parent
if str(UI_DIR) not in sys.path:
    sys.path.insert(0, str(UI_DIR))

from data import FactoryMonitor  # noqa: E402

STATIC_DIR = UI_DIR / "static"
MAX_JSON_BODY = 64 * 1024  # 64 KiB


class WheelhouseServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        monitor: FactoryMonitor,
        base_path: str,
    ) -> None:
        self.monitor = monitor
        self.base_path = base_path.rstrip("/")
        self.stop_event = threading.Event()
        super().__init__(server_address, WheelhouseHandler)


class WheelhouseHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: WheelhouseServer

    def log_message(self, format: str, *args: Any) -> None:
        # Keep logs concise and quiet for healthz probes.
        if args and isinstance(args[0], str) and "/healthz" in args[0]:
            return
        sys.stderr.write(f"[wheelhouse] {self.address_string()} - {format % args}\n")

    def _strip_base(self, raw_path: str) -> str | None:
        base = self.server.base_path
        if not base:
            return raw_path or "/"
        if raw_path == base:
            return "__REDIRECT_SLASH__"
        if raw_path.startswith(base + "/"):
            return raw_path[len(base) :]
        return None

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        *,
        cache_control: str = "no-store",
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict[str, Any]:
        length_str = self.headers.get("Content-Length", "0")
        try:
            length = int(length_str)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length") from exc
        if length < 0 or length > MAX_JSON_BODY:
            raise ValueError("Request body too large")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise ValueError("Invalid JSON body") from exc
        if not isinstance(parsed, dict):
            raise ValueError("JSON body must be an object")
        return parsed

    def _serve_index(self) -> None:
        index_path = STATIC_DIR / "index.html"
        if not index_path.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return
        html = index_path.read_text(encoding="utf-8")
        for asset in ("app.css", "app.js"):
            p = STATIC_DIR / asset
            if p.is_file():
                ver = int(p.stat().st_mtime)
                html = html.replace(f"./static/{asset}", f"./static/{asset}?v={ver}")
        self._send_bytes(
            HTTPStatus.OK,
            html.encode("utf-8"),
            "text/html; charset=utf-8",
            cache_control="no-store",
        )

    def _serve_static(self, rel_name: str, *, cache_control: str = "no-store", head_only: bool = False) -> None:
        root = STATIC_DIR.resolve()
        candidate = (root / rel_name).resolve()
        try:
            if not candidate.is_relative_to(root) or not candidate.is_file():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
                return
        except ValueError:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return
        mime, _ = mimetypes.guess_type(candidate.name)
        if not mime:
            mime = "application/octet-stream"
        if mime.startswith("text/") or mime in ("application/javascript", "image/svg+xml"):
            mime = f"{mime}; charset=utf-8"
        data = candidate.read_bytes()
        if head_only:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", cache_control)
            self.end_headers()
            return
        self._send_bytes(
            HTTPStatus.OK,
            data,
            mime,
            cache_control=cache_control,
        )

    def _serve_sse_tmux(self, name: str) -> None:
        if name not in self.server.monitor.allowed_pane_names():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown crew seat: {name}"})
            return

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        last_hash: str | None = None
        last_alive: bool | None = None
        last_ping = time.monotonic()

        try:
            while not self.server.stop_event.is_set():
                snap = self.server.monitor.capture_pane(name)
                if snap["hash"] != last_hash or snap["alive"] != last_alive:
                    event_name = "pane" if snap["alive"] else "asleep"
                    data_str = json.dumps(snap, separators=(",", ":"))
                    frame = f"event: {event_name}\ndata: {data_str}\n\n".encode("utf-8")
                    self.wfile.write(frame)
                    self.wfile.flush()
                    last_hash = snap["hash"]
                    last_alive = snap["alive"]
                    last_ping = time.monotonic()
                elif (time.monotonic() - last_ping) >= 15.0:
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
                    last_ping = time.monotonic()

                interval = 1.2 if snap["alive"] else 2.5
                self.server.stop_event.wait(interval)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            return

    def do_HEAD(self) -> None:
        parsed = urlsplit(self.path)
        sub = self._strip_base(parsed.path)
        if sub == "/healthz":
            body = b'{"status":"ok"}'
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        if sub == "__REDIRECT_SLASH__":
            self.send_response(HTTPStatus.PERMANENT_REDIRECT)
            self.send_header("Location", f"{self.server.base_path}/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if sub and sub.startswith("/static/"):
            rel = unquote(sub[len("/static/") :])
            self._serve_static(rel, cache_control="no-store", head_only=True)
            return
        self.send_response(HTTPStatus.OK if sub == "/" else HTTPStatus.NOT_FOUND)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urlsplit(self.path)
        sub = self._strip_base(parsed.path)
        if sub is None:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return
        if sub == "__REDIRECT_SLASH__":
            self.send_response(HTTPStatus.PERMANENT_REDIRECT)
            self.send_header("Location", f"{self.server.base_path}/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        # Fast constant health check (no subprocesses, no disk reads)
        if sub == "/healthz":
            self._send_json(HTTPStatus.OK, {"status": "ok"})
            return

        if sub == "/" or sub == "/index.html":
            self._serve_index()
            return

        if sub.startswith("/static/"):
            rel = unquote(sub[len("/static/") :])
            self._serve_static(rel, cache_control="no-store")
            return

        if sub == "/api/overview":
            try:
                payload = self.server.monitor.overview()
                self._send_json(HTTPStatus.OK, payload)
            except Exception as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
            return

        if sub == "/api/deploy/refresh":
            payload = self.server.monitor.get_deploy_status(force=True)
            self._send_json(HTTPStatus.OK, payload)
            return

        if sub.startswith("/api/tmux/"):
            parts = [unquote(p) for p in sub[len("/api/tmux/") :].split("/") if p]
            if len(parts) == 2 and parts[1] == "stream":
                self._serve_sse_tmux(parts[0])
                return
            if len(parts) == 2 and parts[1] == "snapshot":
                try:
                    snap = self.server.monitor.capture_pane(parts[0])
                    self._send_json(HTTPStatus.OK, snap)
                except ValueError as exc:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
                return

        if sub.startswith("/api/shots/"):
            parts = [unquote(p) for p in sub[len("/api/shots/") :].split("/") if p]
            if len(parts) == 2:
                shot_path = self.server.monitor.resolve_shot_path(parts[0], parts[1])
                if shot_path is not None:
                    mime, _ = mimetypes.guess_type(shot_path.name)
                    self._send_bytes(
                        HTTPStatus.OK,
                        shot_path.read_bytes(),
                        mime or "image/png",
                        cache_control="private, max-age=300",
                    )
                    return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def do_POST(self) -> None:
        parsed = urlsplit(self.path)
        sub = self._strip_base(parsed.path)
        if sub is None:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return

        if sub == "/api/deploy/refresh":
            payload = self.server.monitor.get_deploy_status(force=True)
            self._send_json(HTTPStatus.OK, payload)
            return

        if sub == "/api/tickets/new":
            try:
                body = self._read_json_body()
                result = self.server.monitor.create_idea_ticket(
                    str(body.get("title", "")),
                    str(body.get("body", "")),
                )
                self._send_json(HTTPStatus.CREATED, result)
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            except Exception as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
            return

        if sub.startswith("/api/tickets/") and sub.endswith("/reply"):
            parts = [unquote(p) for p in sub[len("/api/tickets/") :].split("/") if p]
            if len(parts) == 2 and parts[1] == "reply":
                try:
                    body = self._read_json_body()
                    result = self.server.monitor.reply_blocked_ticket(
                        parts[0],
                        str(body.get("reply", "")),
                    )
                    self._send_json(HTTPStatus.OK, result)
                except ValueError as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                except FileNotFoundError as exc:
                    self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
                except Exception as exc:
                    self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
                return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    default_repo = UI_DIR.parent.parent
    parser = argparse.ArgumentParser(description="Wheelhouse Lite factory monitor")
    parser.add_argument("--host", default="127.0.0.1", help="Loopback bind host (default: 127.0.0.1)")
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("APPHUB_PORT", "8820")),
        help="Port to listen on (default: $APPHUB_PORT or 8820)",
    )
    parser.add_argument(
        "--base-path",
        default=os.environ.get("APPHUB_BASE_PATH", "/personal/apps/factory"),
        help="External base path prefix (default: $APPHUB_BASE_PATH or /personal/apps/factory)",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=default_repo,
        help="Path to the twenty-questions repo root",
    )
    parser.add_argument(
        "--pid-file",
        type=Path,
        default=None,
        help="Optional PID file written on startup and removed on clean exit",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.host not in ("127.0.0.1", "::1", "localhost"):
        sys.stderr.write(f"Refusing non-loopback host: {args.host}\n")
        return 2

    monitor = FactoryMonitor(args.repo_root)
    monitor.prime_caches()
    server = WheelhouseServer((args.host, args.port), monitor, args.base_path)

    pid_file: Path | None = args.pid_file
    if pid_file is not None:
        pid_file.parent.mkdir(parents=True, exist_ok=True)
        pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")

    def _handle_signal(signum: int, _frame: Any) -> None:
        server.stop_event.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    prefix = server.base_path or ""
    sys.stderr.write(
        f"[wheelhouse] serving http://{args.host}:{args.port}{prefix}/ (repo={args.repo_root})\n"
    )
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.stop_event.set()
        server.server_close()
        if pid_file is not None:
            try:
                if pid_file.read_text(encoding="utf-8").strip() == str(os.getpid()):
                    pid_file.unlink(missing_ok=True)
            except OSError:
                pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
