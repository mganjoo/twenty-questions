"""Safe ANSI SGR escape sequence to HTML converter for tmux capture-pane output.

Handles standard 8/16 foreground & background colors, 256-color (38;5;n / 48;5;n),
24-bit RGB truecolor (38;2;r;g;b / 48;2;r;g;b), bold, dim, italic, underline,
strikethrough, and inverse. Strips non-SGR CSI/OSC control sequences and escapes
all HTML entities before wrapping styled spans.
"""

from __future__ import annotations

import html
import re

# CSI sequences (e.g. \x1b[31m, \x1b[2K), OSC sequences (\x1b]...BEL/ST), and simple 2-byte ESC.
_ANSI_TOKEN_RE = re.compile(
    r"\x1b\[([0-9;?]*)([A-Za-z])"
    r"|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"
    r"|\x1b[()][A-Za-z0-9]"
    r"|\x1b[A-Za-z=<>]"
)

_BASIC_FG = {
    30: "#1e293b",
    31: "#f87171",
    32: "#34d399",
    33: "#fbbf24",
    34: "#60a5fa",
    35: "#c084fc",
    36: "#22d3ee",
    37: "#e2e8f0",
    90: "#64748b",
    91: "#fca5a5",
    92: "#6ee7b7",
    93: "#fde68a",
    94: "#93c5fd",
    95: "#d8b4fe",
    96: "#67e8f9",
    97: "#f8fafc",
}

_BASIC_BG = {
    40: "#0f172a",
    41: "#7f1d1d",
    42: "#064e3b",
    43: "#78350f",
    44: "#1e3a8a",
    45: "#581c87",
    46: "#164e63",
    47: "#cbd5e1",
    100: "#334155",
    101: "#b91c1c",
    102: "#047857",
    103: "#b45309",
    104: "#1d4ed8",
    105: "#7e22ce",
    106: "#0e7490",
    107: "#f1f5f9",
}

_ANSI_256_STANDARD = [
    "#1e293b", "#f87171", "#34d399", "#fbbf24",
    "#60a5fa", "#c084fc", "#22d3ee", "#e2e8f0",
    "#64748b", "#fca5a5", "#6ee7b7", "#fde68a",
    "#93c5fd", "#d8b4fe", "#67e8f9", "#f8fafc",
]


def _color_256(idx: int) -> str | None:
    if idx < 0 or idx > 255:
        return None
    if idx < 16:
        return _ANSI_256_STANDARD[idx]
    if idx < 232:
        n = idx - 16
        levels = (0, 95, 135, 175, 215, 255)
        r = levels[(n // 36) % 6]
        g = levels[(n // 6) % 6]
        b = levels[n % 6]
        return f"#{r:02x}{g:02x}{b:02x}"
    gray = 8 + (idx - 232) * 10
    return f"#{gray:02x}{gray:02x}{gray:02x}"


def _clamp_byte(val: int) -> int:
    return max(0, min(255, val))


class _StyleState:
    __slots__ = ("fg", "bg", "bold", "dim", "italic", "underline", "inverse", "strike")

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.fg: str | None = None
        self.bg: str | None = None
        self.bold = False
        self.dim = False
        self.italic = False
        self.underline = False
        self.inverse = False
        self.strike = False

    def css(self) -> str:
        parts: list[str] = []
        fg = self.fg
        bg = self.bg
        if self.inverse:
            fg, bg = bg or "#0d1117", fg or "#e2e8f0"
        if fg:
            parts.append(f"color:{fg}")
        if bg:
            parts.append(f"background-color:{bg}")
        if self.bold:
            parts.append("font-weight:700")
        if self.dim:
            parts.append("opacity:0.65")
        if self.italic:
            parts.append("font-style:italic")
        decor: list[str] = []
        if self.underline:
            decor.append("underline")
        if self.strike:
            decor.append("line-through")
        if decor:
            parts.append(f"text-decoration:{' '.join(decor)}")
        return ";".join(parts)

    def apply_sgr(self, params: list[int]) -> None:
        if not params:
            self.reset()
            return
        i = 0
        n = len(params)
        while i < n:
            code = params[i]
            if code == 0:
                self.reset()
            elif code == 1:
                self.bold = True
            elif code == 2:
                self.dim = True
            elif code == 3:
                self.italic = True
            elif code == 4:
                self.underline = True
            elif code == 7:
                self.inverse = True
            elif code == 9:
                self.strike = True
            elif code == 22:
                self.bold = False
                self.dim = False
            elif code == 23:
                self.italic = False
            elif code == 24:
                self.underline = False
            elif code == 27:
                self.inverse = False
            elif code == 29:
                self.strike = False
            elif code in _BASIC_FG:
                self.fg = _BASIC_FG[code]
            elif code == 39:
                self.fg = None
            elif code in _BASIC_BG:
                self.bg = _BASIC_BG[code]
            elif code == 49:
                self.bg = None
            elif code in (38, 48):
                is_fg = code == 38
                if i + 2 < n and params[i + 1] == 5:
                    color = _color_256(params[i + 2])
                    if color:
                        if is_fg:
                            self.fg = color
                        else:
                            self.bg = color
                    i += 2
                elif i + 4 < n and params[i + 1] == 2:
                    r = _clamp_byte(params[i + 2])
                    g = _clamp_byte(params[i + 3])
                    b = _clamp_byte(params[i + 4])
                    color = f"#{r:02x}{g:02x}{b:02x}"
                    if is_fg:
                        self.fg = color
                    else:
                        self.bg = color
                    i += 4
            i += 1


def ansi_to_html(text: str) -> str:
    """Convert ANSI-escaped terminal text into safe HTML."""
    # Strip carriage returns used in progress redraws cleanly.
    cleaned = text.replace("\r\n", "\n").replace("\r", "")
    state = _StyleState()
    out: list[str] = []
    pos = 0
    span_open = False

    def emit_text(chunk: str) -> None:
        nonlocal span_open
        if not chunk:
            return
        escaped = html.escape(chunk, quote=False)
        css = state.css()
        if css:
            if not span_open:
                out.append(f'<span style="{css}">')
                span_open = True
            out.append(escaped)
        else:
            if span_open:
                out.append("</span>")
                span_open = False
            out.append(escaped)

    for match in _ANSI_TOKEN_RE.finditer(cleaned):
        emit_text(cleaned[pos : match.start()])
        pos = match.end()
        csi_params, csi_cmd = match.group(1), match.group(2)
        if csi_cmd == "m" and (csi_params is not None) and "?" not in csi_params:
            prev_css = state.css()
            if not csi_params:
                nums = [0]
            else:
                nums = [int(p) if p.isdigit() else 0 for p in csi_params.split(";")]
            state.apply_sgr(nums)
            next_css = state.css()
            if prev_css != next_css and span_open:
                out.append("</span>")
                span_open = False

    emit_text(cleaned[pos:])
    if span_open:
        out.append("</span>")
    return "".join(out)
