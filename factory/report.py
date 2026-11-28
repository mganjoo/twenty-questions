"""Factory effectiveness report from history/events.jsonl.

Usage: factory.sh report [--since YYYY-MM-DD]

Per worker: spawns, claims, hand-ins to review, merges (first-try or after bounces),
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
print("Transcripts: the 'transcript' field of each 'spawned' event in history/events.jsonl.")
