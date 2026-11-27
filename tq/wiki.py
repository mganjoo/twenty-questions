"""Snapshot a Wikipedia article as Markdown for the answerer to read.

Uses the MediaWiki API's plain-text extract and records the revision id, so a
game can always be traced back to the exact article text the answerer saw.
No model is involved, so nothing in the reference can be hallucinated.
"""

from __future__ import annotations

import json
import re
import urllib.parse
import urllib.request
from datetime import date

API = "https://en.wikipedia.org/w/api.php"
USER_AGENT = "twenty-questions-benchmark/0.1 (research prototype)"

# Sections that add tokens but nothing an answerer needs.
SKIP_SECTIONS = {"see also", "notes", "references", "citations", "sources",
                 "further reading", "external links", "bibliography"}


def fetch_article(title: str) -> dict:
    params = {
        "action": "query", "format": "json", "formatversion": "2", "redirects": "1",
        "titles": title, "prop": "extracts|revisions", "rvprop": "ids",
        "explaintext": "1", "exsectionformat": "wiki",
    }
    req = urllib.request.Request(f"{API}?{urllib.parse.urlencode(params)}",
                                 headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as resp:
        page = json.load(resp)["query"]["pages"][0]
    if page.get("missing"):
        raise ValueError(f"no Wikipedia article titled {title!r}")
    return {"title": page["title"], "revid": page["revisions"][0]["revid"], "text": page["extract"]}


def to_markdown(article: dict) -> str:
    out, skipping = [], False
    for line in article["text"].splitlines():
        m = re.match(r"^(={2,6})\s*(.*?)\s*\1$", line)
        if m:
            level, heading = len(m.group(1)), m.group(2)
            if level == 2:
                skipping = heading.lower() in SKIP_SECTIONS
            if not skipping:
                out.append(f"{'#' * level} {heading}")
            continue
        if not skipping:
            out.append(line)
    body = re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()
    # Plain-text extracts leave "(; " where pronunciation templates were removed.
    body = re.sub(r"\(\s*;\s*", "(", body)
    url = f"https://en.wikipedia.org/w/index.php?title={urllib.parse.quote(article['title'])}&oldid={article['revid']}"
    return (f"# {article['title']}\n\n"
            f"Source: {url} (snapshot {date.today().isoformat()})\n\n{body}\n")
