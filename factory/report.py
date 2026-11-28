"""Factory effectiveness report from history/events.jsonl.

Usage: factory.sh report [--since YYYY-MM-DD]

Per worker: tokens (from each session's transcript, also split by model, ticket and day), plan usage, spawns, claims, hand-ins to review, merges (first-try or after bounces),
bounces back from review, failed merges, escalations, blocks, reclaims, and the
median time from claim to review. Then the same totals per model class.
"""
import json
import statistics
import sys
from collections import defaultdict
from datetime import datetime

path, args = sys.argv[1], sys.argv[2:]
since = args[args.index("--since") + 1] if "--since" in args else ""

try:
    events = [json.loads(l) for l in open(path) if l.strip()]
except FileNotFoundError:
    if "--brief" in args:
        print("plan usage: not reported yet (no factory session has run)")
        sys.exit(0)
    sys.exit("no history yet")
events = [e for e in events if e["ts"] >= since]

real_stdout = sys.stdout
if "--brief" in args:  # only the one-line spend summary at the end
    sys.stdout = open(__import__("os").devnull, "w")

model_of = {}
stats = defaultdict(lambda: defaultdict(int))
claim_at = {}  # (ticket, worker) -> ts
claim_class = {}  # (ticket, worker) -> class when claimed (a different class on hand-back = escalation)
durations = defaultdict(list)
submitted_by = {}  # ticket -> worker who last sent it to review
bounces = defaultdict(int)  # ticket -> times sent back from review

for e in events:
    t, kind = e.get("ticket"), e["event"]
    if kind == "spawned":
        model_of[e["worker"]] = e["model"]
        stats[e["worker"]]["spawns"] += 1
    elif kind == "claimed":
        stats[e["worker"]]["claims"] += 1
        claim_at[(t, e["worker"])] = e["ts"]
        claim_class[(t, e["worker"])] = e.get("class")
    elif kind == "moved":
        who, frm, to = e.get("assignee", ""), e["from"], e["to"]
        if frm == "doing" and to == "review" and who:
            stats[who]["reviews"] += 1
            submitted_by[t] = who
            if (t, who) in claim_at:
                a = datetime.fromisoformat(claim_at.pop((t, who)))
                durations[who].append((datetime.fromisoformat(e["ts"]) - a).total_seconds() / 60)
        elif frm == "review" and to == "ready" and t in submitted_by:
            stats[submitted_by[t]]["bounced"] += 1
            bounces[t] += 1
        elif frm == "doing" and to == "blocked" and who:
            stats[who]["blocked"] += 1
        elif frm == "doing" and to == "ready" and who and e["actor"] != who:
            stats[who]["reclaimed"] += 1
        elif frm == "doing" and to == "ready" and who and e.get("class") != claim_class.get((t, who)):
            stats[who]["escalated"] += 1
    elif kind == "merge_failed" and t in submitted_by:
        stats[submitted_by[t]]["merge_failed"] += 1
    elif kind == "merged" and t in submitted_by:
        w = submitted_by[t]
        stats[w]["merged"] += 1
        stats[w]["merged_first_try"] += bounces[t] == 0
        stats[w]["lines"] += int(e.get("lines") or 0)

workers = sorted(w for w in stats if w in model_of or stats[w]["claims"])
cols = ["spawns", "claims", "reviews", "merged", "merged_first_try", "bounced",
        "merge_failed", "escalated", "blocked", "reclaimed", "lines"]
short = ["spawn", "claim", "review", "merged", "1st-try", "bounce", "mfail", "escal", "block", "reclm", "lines"]


def table(rows):
    print(f"{'':16}{'model':8}" + "".join(f"{c:>8}" for c in short) + f"{'med min':>9}")
    for name, model, s, d in rows:
        med = f"{statistics.median(d):.0f}" if d else "-"
        print(f"{name:16}{model:8}" + "".join(f"{s[c]:>8}" for c in cols) + f"{med:>9}")


print(f"events: {len(events)}" + (f" since {since}" if since else ""))
print("\nby worker")
table([(w, model_of.get(w, "?"), stats[w], durations[w]) for w in workers])

by_model = defaultdict(lambda: defaultdict(int))
by_model_d = defaultdict(list)
for w in workers:
    m = model_of.get(w, "?")
    for c in cols:
        by_model[m][c] += stats[w][c]
    by_model_d[m] += durations[w]
print("\nby model")
table([(m, "", by_model[m], by_model_d[m]) for m in sorted(by_model)])
print("\nmerge rate = merged / claims; first-try = merged without a bounce from review.")

# Work log entries, counted straight from the ticket files ("- **call** (who, date): ...").
import os
import re

wl = defaultdict(lambda: defaultdict(int))
tickets = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tickets")
for root, _, files in os.walk(tickets):
    for f in files:
        for m in re.finditer(r"^- \*\*(call|pivot|issue|skip|risk)\*\* \(([^,)]+)", open(os.path.join(root, f)).read(), re.M):
            wl[m.group(2).strip()][m.group(1)] += 1
if wl:
    kinds = ["call", "pivot", "issue", "skip", "risk"]
    print("\nwork log entries, from the ticket files")
    print(f"{'':16}" + "".join(f"{k:>7}" for k in kinds))
    for w in sorted(wl):
        print(f"{w:16}" + "".join(f"{wl[w][k]:>7}" for k in kinds))

# ---- token usage, read from each spawned session's transcript (+ its subagents) ----
import glob
import os

TOK = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"]

# When was each worker holding which ticket? (claim -> it left doing/)
holding = defaultdict(list)  # worker -> [(start, end, ticket)]
open_claim = {}
for e in events:
    if e["event"] == "claimed":
        open_claim[e["worker"]] = (e["ts"], e["ticket"])
    elif e["event"] == "moved" and e.get("assignee") in open_claim:
        if e.get("from") == "doing":
            start, t = open_claim.pop(e["assignee"])
            holding[e["assignee"]].append((start, e["ts"], t))
for w, (start, t) in open_claim.items():
    holding[w].append((start, "9999", t))


def ticket_at(worker, ts):
    for a, b, t in holding.get(worker, []):
        if a <= ts <= b:
            return t
    return "(idle/overhead)"


now = datetime.now().astimezone()
today, hour_ago = now.date().isoformat(), (now - __import__("datetime").timedelta(hours=1)).isoformat(timespec="seconds")
by_session = defaultdict(lambda: defaultdict(float))
by_ticket = defaultdict(lambda: defaultdict(float))
by_day = defaultdict(lambda: defaultdict(float))
last_hour = defaultdict(float)
for e in events:
    if e["event"] != "spawned" or not e.get("transcript"):
        continue
    w, tr = e["worker"], e["transcript"]
    files = [tr] + glob.glob(os.path.join(tr[:-6], "**", "*.jsonl"), recursive=True)
    seen = set()
    for f in files:
        if not os.path.exists(f):
            continue
        for line in open(f):
            try:
                d = json.loads(line)
            except ValueError:
                continue
            m = d.get("message")
            if not isinstance(m, dict) or not m.get("usage") or m.get("id") in seen:
                continue
            seen.add(m.get("id"))
            ts = datetime.fromisoformat(d["timestamp"].replace("Z", "+00:00")).astimezone().isoformat(timespec="seconds")
            u = m["usage"]
            for c in TOK:
                v = u.get(c) or 0
                by_session[(w, model_of.get(w, "?"))][c] += v
                by_ticket[ticket_at(w, ts)][c] += v
                by_day[ts[:10]][c] += v
                if ts >= hour_ago:
                    last_hour[c] += v


def k(n):
    return f"{n / 1000:.0f}k" if n < 10**6 else f"{n / 10**6:.1f}M"


def plan_usage():
    """Plan quota from the latest status-line JSON a factory session saved (factory/statusline.sh)."""
    f = os.path.join(os.path.dirname(os.path.abspath(__file__)), "workers", "usage.json")
    try:
        r = json.load(open(f)).get("rate_limits") or {}
        age = int((now.timestamp() - os.path.getmtime(f)) / 60)
    except (OSError, ValueError):
        return "plan usage: not reported yet (appears once a factory session has made a request)"
    parts = []
    for key, name in (("five_hour", "5h"), ("seven_day", "7d")):
        w = r.get(key)
        if not w or w.get("resets_at", 0) < now.timestamp():
            parts.append(f"{name} window reset")
            continue
        resets = datetime.fromtimestamp(w["resets_at"]).astimezone()
        when = resets.strftime("%H:%M") if resets.date() == now.date() else resets.strftime("%a %H:%M")
        parts.append(f"{name} {w['used_percentage']:.0f}% used (resets {when})")
    return "plan usage: " + ", ".join(parts) + f"  [as of {age}m ago]"


def spend_line():
    t = by_day.get(today, {})
    return (f"tokens today: {k(t.get('output_tokens', 0))} out, {k(t.get('cache_read_input_tokens', 0))} cache read; "
            f"last hour: {k(last_hour['output_tokens'])} out")


if "--brief" in args:  # two lines for factory.sh status
    sys.stdout = real_stdout
    print(spend_line())
    print(plan_usage())
    sys.exit()


def usage_table(title, rows):
    print(f"\n{title}")
    print(f"{'':22}{'input':>9}{'cache wr':>10}{'cache rd':>10}{'output':>9}")
    for name, u in rows:
        print(f"{name:22}" + "".join(f"{k(u[c]):>{wd}}" for c, wd in zip(TOK, (9, 10, 10, 9))))


if by_session:
    usage_table("tokens by worker", [(f"{w} ({m})", u) for (w, m), u in sorted(by_session.items())])
    per_model = defaultdict(lambda: defaultdict(float))
    for (w, m), u in by_session.items():
        for c in TOK:
            per_model[m][c] += u[c]
    usage_table("tokens by model", sorted(per_model.items()))
    usage_table("tokens by ticket (mayor and idle time count as overhead)", sorted(by_ticket.items()))
    usage_table("tokens by day", sorted(by_day.items()))
print("\n" + spend_line())
print(plan_usage())
