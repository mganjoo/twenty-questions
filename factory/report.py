"""Factory effectiveness report from history/events.jsonl.

Usage: factory.sh report [--since YYYY-MM-DD]
       factory.sh calls [--kind call|pivot|issue|skip|risk|all] [--since YYYY-MM-DD]

Per worker: tokens (from each session's transcript, also split by model and by ticket), spawns, claims, hand-ins to review, merges (first-try or after bounces),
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
    sys.exit("no history yet")
events = [e for e in events if e["ts"] >= since]

if "--worklog" in args:  # factory.sh calls: list Work log entries across all tickets
    kind = args[args.index("--kind") + 1] if "--kind" in args else "call"
    rows = [e for e in events if e["event"] == "worklog" and kind in (e["kind"], "all")]
    for e in rows:
        print(f"{e['ts'][:16]}  {e['ticket']}  {e['actor']:<13} {e['kind']:<6} {e['text']}")
    print(f"{len(rows)} {kind if kind != 'all' else 'work log'} entries" + (f" since {since}" if since else ""))
    sys.exit()

model_of = {}
stats = defaultdict(lambda: defaultdict(int))
claim_at = {}  # (ticket, worker) -> ts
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
    elif kind == "escalated" and e.get("assignee"):
        stats[e["assignee"]]["escalated"] += 1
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

wl = defaultdict(lambda: defaultdict(int))
for e in events:
    if e["event"] == "worklog":
        wl[e["actor"]][e["kind"]] += 1
if wl:
    kinds = ["call", "pivot", "issue", "skip", "risk"]
    print("\nwork log entries (factory.sh calls --kind <kind|all> lists them)")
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
    elif e["event"] in ("moved", "escalated") and e.get("assignee") in open_claim:
        if e["event"] == "escalated" or e.get("from") == "doing":
            start, t = open_claim.pop(e["assignee"])
            holding[e["assignee"]].append((start, e["ts"], t))
for w, (start, t) in open_claim.items():
    holding[w].append((start, "9999", t))


def ticket_at(worker, ts):
    for a, b, t in holding.get(worker, []):
        if a <= ts <= b:
            return t
    return "(idle/overhead)"


by_session = defaultdict(lambda: defaultdict(int))
by_ticket = defaultdict(lambda: defaultdict(int))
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
            for k in TOK:
                v = m["usage"].get(k) or 0
                by_session[(w, model_of.get(w, "?"))][k] += v
                by_ticket[ticket_at(w, ts)][k] += v


def k(n):
    return f"{n / 1000:.0f}k" if n < 10**6 else f"{n / 10**6:.1f}M"


def usage_table(title, rows):
    print(f"\n{title}")
    print(f"{'':22}{'input':>9}{'cache wr':>10}{'cache rd':>10}{'output':>9}")
    for name, u in rows:
        print(f"{name:22}" + "".join(f"{k(u[c]):>{wd}}" for c, wd in zip(TOK, (9, 10, 10, 9))))


if by_session:
    usage_table("tokens by worker", [(f"{w} ({m})", u) for (w, m), u in sorted(by_session.items())])
    per_model = defaultdict(lambda: defaultdict(int))
    for (w, m), u in by_session.items():
        for c in TOK:
            per_model[m][c] += u[c]
    usage_table("tokens by model", sorted(per_model.items()))
    usage_table("tokens by ticket (mayor and idle time count as overhead)", sorted(by_ticket.items()))
