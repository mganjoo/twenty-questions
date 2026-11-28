#!/usr/bin/env bash
# Software factory CLI: tickets as markdown files, status = folder.
# Works from the main checkout or any worker worktree; always operates on the
# main checkout's factory/ (tickets are gitignored and shared by absolute path).
set -euo pipefail

ROOT="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)"
F="$ROOT/factory"
T="$F/tickets"
STATES=(inbox ready doing review blocked done)
SESSION=factory
ACTOR="${FACTORY_ACTOR:-${USER:-someone}}"
STALE_MIN=30

mkdir -p "$F/workers" "$ROOT/.worktrees"
for s in "${STATES[@]}"; do mkdir -p "$T/$s"; done

die() { echo "factory: $*" >&2; exit 1; }
now() { date '+%Y-%m-%d %H:%M'; }
log() { echo "$(now) [$ACTOR] $*" >>"$F/log.md"; }
H="$F/history"; mkdir -p "$H"
ev() { # event [key=value ...] -> one JSON line in history/events.jsonl (kept forever, for analysis)
  python3 - "$ACTOR" "$@" >>"$H/events.jsonl" <<'PYEV'
import json, sys, datetime
actor, event, *kv = sys.argv[1:]
d = {"ts": datetime.datetime.now().astimezone().isoformat(timespec="seconds"), "actor": actor, "event": event}
for x in kv:
    k, _, v = x.partition("=")
    d[k] = v
print(json.dumps(d))
PYEV
}
tid() { basename "$1" .md | cut -c1-4; }

find_ticket() { # id -> path
  local id; id=$(printf '%04d' "$((10#$1))")
  local p; p=$(ls "$T"/*/"$id"-*.md 2>/dev/null | head -1 || true)
  [[ -n "$p" ]] || die "no ticket $id"
  echo "$p"
}
field() { sed -n "s/^$2: *//p" "$1" | head -1; }
set_field() { # file key value  (only inside frontmatter)
  K="$2" V="$3" perl -0pi -e 's/\A(---\n(?:.*\n)*?)\Q$ENV{K}\E:.*\n/$1$ENV{K}: $ENV{V}\n/' "$1"
}
add_note() { printf '\n**%s** (%s): %s\n' "$ACTOR" "$(now)" "$2" >>"$1"; }

cmd_new() { # title [class]
  local title="${1:?title}" class="${2:-}"
  local slug; slug=$(echo "$title" | tr 'A-Z' 'a-z' | tr -cs 'a-z0-9' '-' | sed 's/^-//;s/-$//' | cut -c1-40)
  while :; do
    local max; max=$(ls "$T"/*/ 2>/dev/null | grep -oE '^[0-9]{4}' | sort -n | tail -1 || true)
    local id; id=$(printf '%04d' $((10#${max:-0} + 1)))
    local p="$T/inbox/$id-$slug.md"
    if (set -o noclobber; ID=$id TITLE=$title CLASS=$class BY=$ACTOR DATE=$(now) \
          perl -pe 's/\@(ID|TITLE|CLASS|BY|DATE)\@/$ENV{$1}/g' "$F/TEMPLATE.md" >"$p") 2>/dev/null; then
      log "filed $id $title"; ev filed ticket="$id" title="$title"; echo "$p"; return
    fi
  done
}

deps_done() { # ticket -> success if every depends_on id is in done/
  local d
  for d in $(field "$1" depends_on | grep -oE '[0-9]+' || true); do
    ls "$T"/done/"$(printf '%04d' "$((10#$d))")"-*.md >/dev/null 2>&1 || return 1
  done
}

cmd_claim() { # worker class -> prints path of claimed ticket, exit 1 if none
  local who="${1:?worker}" class="${2:?class}"
  for f in $(ls "$T"/ready/*.md 2>/dev/null | sort); do
    [[ "$(field "$f" class)" == "$class" ]] || continue
    deps_done "$f" || continue
    local dest="$T/doing/$(basename "$f")"
    if mv "$f" "$dest" 2>/dev/null; then   # rename is atomic: only one claimer wins
      set_field "$dest" assignee "$who"
      ACTOR=$who add_note "$dest" "claimed"
      ACTOR=$who log "claimed $(basename "$f" .md)"
      ACTOR=$who ev claimed ticket="$(tid "$f")" class="$class" worker="$who"
      echo "$dest"; return 0
    fi
  done
  return 1
}

cmd_move() { # id state [note]
  local p; p=$(find_ticket "$1"); local s="${2:?state}"
  [[ " ${STATES[*]} " == *" $s "* ]] || die "bad state $s"
  local from; from=$(basename "$(dirname "$p")")
  ev moved ticket="$(tid "$p")" from="$from" to="$s" class="$(field "$p" class)" assignee="$(field "$p" assignee)" note="${3:-}"
  [[ -n "${3:-}" ]] && add_note "$p" "$3"
  [[ "$s" == ready || "$s" == inbox ]] && set_field "$p" assignee ""
  mv "$p" "$T/$s/"
  log "moved $(basename "$p" .md) -> $s${3:+: $3}"
}

WLOG_KINDS="call pivot issue skip risk"
cmd_wlog() { # id kind text : append to the ticket's Work log and the history
  local p; p=$(find_ticket "$1"); local kind="${2:?kind}" text="${3:?text}"
  [[ " $WLOG_KINDS " == *" $kind "* ]] || die "kind must be one of: $WLOG_KINDS"
  LINE="- **$kind** ($ACTOR, $(now)): $text" perl -0pi -e '
    my $l = $ENV{LINE};
    if (/^## Work log\n/m) { s/(^## Work log\n(?:(?!^## ).*\n)*?)(\n*)(?=^## |\z)/$1$l\n$2/m }
    elsif (/^## Thread/m)  { s/^## Thread/## Work log\n\n$l\n\n## Thread/m }
    else                    { $_ .= "\n## Work log\n\n$l\n" }
    s/^## Work log\n(?=- )/## Work log\n\n/m;' "$p"
  ev worklog ticket="$(tid "$p")" kind="$kind" text="$text"
}

cmd_calls() { python3 "$F/report.py" "$H/events.jsonl" --worklog "$@"; }

cmd_note() { local p; p=$(find_ticket "$1"); add_note "$p" "${2:?text}"; }

cmd_escalate() { # id reason
  local p; p=$(find_ticket "$1"); local c; c=$(field "$p" class)
  case "$c" in haiku) c=sonnet ;; sonnet) c=opus ;; *) die "can't escalate past $c" ;; esac
  ev escalated ticket="$(tid "$p")" from_class="$(field "$p" class)" to_class="$c" assignee="$(field "$p" assignee)" reason="${2:-}"
  set_field "$p" class "$c"
  cmd_move "$1" ready "escalated to $c: ${2:-}"
}

cmd_beat() { # worker status...
  local who="${1:?worker}"; shift
  printf 'worker: %s\nupdated: %s\nstatus: %s\n' "$who" "$(now)" "$*" >"$F/workers/$who.md"
}

running() { tmux list-windows -t "$SESSION" -F '#W' 2>/dev/null || true; }

cmd_status() {
  for s in "${STATES[@]}"; do
    local files=("$T/$s"/*.md); [[ -e "${files[0]}" ]] || files=()
    printf '%-8s %2d' "$s" "${#files[@]}"
    if [[ "$s" != done ]]; then
      for f in "${files[@]}"; do
        local a; a=$(field "$f" assignee)
        local w=""; [[ "$s" == ready ]] && ! deps_done "$f" && w=" (waiting on $(field "$f" depends_on))"
        printf '\n         %s [%s]%s%s' "$(basename "$f" .md)" "$(field "$f" class)" "${a:+ @$a}" "$w"
      done
    fi
    echo
  done
  echo; echo "sessions (tmux session '$SESSION'):"
  local live; live=$(running)
  local x; for x in mayor watchdog; do
    printf '  %-13s %-6s %s\n' "$x" "" "$(grep -qx "$x" <<<"$live" && echo up || echo down)"
  done
  while read -r name model _port; do
    [[ -z "$name" || "$name" == \#* ]] && continue
    local hb="$F/workers/$name.md" st="no heartbeat" age=""
    if [[ -f "$hb" ]]; then
      st=$(field "$hb" status)
      age=$(( ($(date +%s) - $(stat -f %m "$hb")) / 60 ))
    fi
    local up=down; grep -qx "$name" <<<"$live" && up=up
    local flag=""; [[ -n "$age" && "$age" -ge "$STALE_MIN" ]] && flag=" STALE"
    printf '  %-13s %-6s %-4s %s%s\n' "$name" "$model" "$up" "${age:+${age}m ago: }$st" "$flag"
  done <"$F/pool.txt"
}

launch() { # name model cwd prompt-file first-message [port]
  local name=$1 model=$2 cwd=$3 pfile=$4 first=$5 port=${6:-}
  local sys; sys="$(sed -e "s|@NAME@|$name|g" -e "s|@MODEL@|$model|g" -e "s|@CLASS@|$model|g" -e "s|@CLI@|$F/factory.sh|g" \
                        -e "s|@ROOT@|$ROOT|g" -e "s|@F@|$F|g" -e "s|@PORT@|$port|g" "$pfile")"
  local sid; sid=$(uuidgen | tr 'A-Z' 'a-z')
  local cmd=(env FACTORY_ACTOR="$name" claude --model "$model" --permission-mode auto -n "$name"
             --session-id "$sid" --append-system-prompt "$sys")
  # The mayor is reachable from the Claude app / claude.ai, so Milind can answer it in chat.
  [[ "$name" == mayor ]] && cmd+=(--remote-control "twenty-questions mayor")
  cmd+=("$first")
  # Every worker instance is recorded so its work can be analyzed later (factory.sh report).
  ev spawned worker="$name" model="$model" session="$sid" cwd="$cwd" port="$port" \
     transcript="$HOME/.claude/projects/$(echo "$cwd" | tr '/.' '--')/$sid.jsonl" \
     prompt="$(basename "$pfile")" prompt_sha="$(git -C "$ROOT" hash-object "$pfile")" main="$(git -C "$ROOT" rev-parse --short main)"
  local q; q=$(printf '%q ' "${cmd[@]}")
  if tmux has-session -t "$SESSION" 2>/dev/null; then
    tmux new-window -d -t "$SESSION" -n "$name" -c "$cwd" "$q"
  else
    tmux new-session -d -s "$SESSION" -n "$name" -c "$cwd" "$q"
  fi
  log "launched $name ($model)"
}

cmd_spawn() { # name (model from pool.txt)
  local name="${1:?name}"
  local model; model=$(awk -v n="$name" '$1==n{print $2}' "$F/pool.txt"); [[ -n "$model" ]] || die "$name not in pool.txt"
  grep -qx "$name" <<<"$(running)" && { echo "$name already running"; return; }
  local wt="$ROOT/.worktrees/$name"
  if [[ ! -d "$wt" ]]; then
    git -C "$ROOT" worktree add -q --detach "$wt" main
    (cd "$wt" && pnpm install --frozen-lockfile --silent)
  fi
  local port; port=$(awk -v n="$name" '$1==n{print $3}' "$F/pool.txt")
  launch "$name" "$model" "$wt" "$F/prompts/worker.md" "/loop Run one worker cycle as described in your system prompt." "$port"
}

cmd_ensure() { # start whatever in the roster (mayor + pool.txt) isn't running; idempotent
  local lock="$F/workers/.ensure.lock"   # one ensure at a time (the watchdog and a human can race)
  [[ -d "$lock" && -n "$(find "$lock" -maxdepth 0 -mmin +10)" ]] && rmdir "$lock"
  mkdir "$lock" 2>/dev/null || return 0
  _ensure; rmdir "$lock"
}
_ensure() {
  local live; live=$(running)
  grep -qx mayor <<<"$live" ||
    launch mayor opus "$ROOT" "$F/prompts/mayor.md" "/loop Run one mayor cycle as described in your system prompt."
  local name
  while read -r -u 3 name _; do   # fd 3: spawn runs pnpm/tmux, which must not eat the loop's input
    [[ -z "$name" || "$name" == \#* ]] && continue
    grep -qx "$name" <<<"$live" || cmd_spawn "$name"
  done 3<"$F/pool.txt"
}

cmd_up() { # start the roster plus a watchdog window that re-runs ensure every 5 minutes
  cmd_ensure
  grep -qx watchdog <<<"$(running)" ||
    tmux new-window -d -t "$SESSION" -n watchdog -c "$ROOT" \
      "while true; do FACTORY_ACTOR=watchdog '$F/factory.sh' ensure; sleep 300; done"
  echo "factory up. watch: tmux attach -t $SESSION"
}

cmd_merge() { # id : rebase t/<id> onto main, test, fast-forward main
  local id; id=$(printf '%04d' "$((10#$1))"); local br="t/$id" mw="$ROOT/.worktrees/merge"
  if ! git -C "$ROOT" rev-parse -q --verify "$br" >/dev/null; then  # no code change: nothing to merge
    ev merged ticket="$id" sha="" commits=0 lines=0
    cmd_move "$id" done "closed (no code change)"; echo "closed $id (no branch)"; return
  fi
  if [[ ! -d "$mw" ]]; then
    git -C "$ROOT" worktree add -q --detach "$mw" main
    (cd "$mw" && pnpm install --frozen-lockfile --silent)
  fi
  cd "$mw"
  git checkout -q --detach "$br"
  if ! git rebase -q main; then git rebase --abort; ev merge_failed ticket="$id" reason=conflict; echo "CONFLICT rebasing $br onto main"; exit 2; fi
  git diff --quiet main HEAD -- pnpm-lock.yaml || pnpm install --frozen-lockfile --silent
  if ! { pnpm -s test && pnpm -s typecheck; } >"$F/workers/merge-$id.out" 2>&1; then
    ev merge_failed ticket="$id" reason=checks
    tail -40 "$F/workers/merge-$id.out"; echo "CHECKS FAILED for $br (full output: $F/workers/merge-$id.out)"; exit 3
  fi
  local head; head=$(git rev-parse HEAD)
  git checkout -q --detach main
  git -C "$ROOT" merge -q --ff-only "$head" || { echo "fast-forward of main failed (main checkout dirty or moved?)"; exit 4; }
  git -C "$ROOT" branch -q -D "$br" || true
  ev merged ticket="$id" sha="$(git -C "$ROOT" rev-parse --short HEAD)" \
     commits="$(git -C "$ROOT" rev-list --count "$(git -C "$ROOT" rev-parse HEAD@{1})..HEAD")" \
     lines="$(git -C "$ROOT" diff --shortstat HEAD@{1} HEAD | tr -d ',' | awk '{print $4+$6}')"
  rm -f "$F/workers/merge-$id.out"
  cmd_move "$id" done "merged to main as $(git -C "$ROOT" rev-parse --short HEAD)"
  echo "merged $br"
}

cmd_shots() { # id -> prints (and creates) the ticket's screenshot folder
  local id; id=$(printf '%04d' "$((10#${1:?id}))"); mkdir -p "$F/shots/$id"; echo "$F/shots/$id"
}

cmd_ship() { # push main to GitHub; Actions tests, deploys and smoke-checks it
  cd "$ROOT"
  local sha; sha=$(git rev-parse --short main)
  [[ "$(git rev-parse main)" == "$(git rev-parse origin/main 2>/dev/null || true)" ]] && { echo "origin/main already at $sha"; return; }
  git push -q origin main && log "pushed main $sha (deploy runs in GitHub Actions)" && ev shipped sha="$sha" && echo "pushed $sha"
}

cmd_ci() { # status of the latest deploy runs on main
  cd "$ROOT"
  gh run list --branch main --workflow deploy.yml --limit 3 \
    --json databaseId,headSha,status,conclusion,createdAt,url \
    --jq '.[] | "\(.headSha[0:7])  \(.status)/\(.conclusion // "-")  \(.createdAt)  \(.url)"'
  echo "failed logs: gh run view <id> --log-failed"
}

cmd_report() { python3 "$F/report.py" "$H/events.jsonl" "$@"; }

cmd_down() { tmux kill-session -t "$SESSION" 2>/dev/null && log "factory stopped" || echo "not running"; }

usage() {
  cat <<EOF
factory.sh new "<title>" [class]     file a ticket in inbox/ (or just drop any .md in tickets/inbox/)
factory.sh status                    tickets by state + worker health
factory.sh up                        start mayor + pool + a watchdog that restarts anything that dies
factory.sh report                    per-worker and per-class effectiveness, from history/events.jsonl
factory.sh down                      stop everything
factory.sh note <id> "<text>"        append to a ticket's thread
factory.sh wlog <id> <kind> "<text>" add to a ticket's Work log; kind: call|pivot|issue|skip|risk
factory.sh calls [--kind K] [--since D]  every Work log entry across tickets (default: judgment calls)
factory.sh move <id> <state> [note]  states: ${STATES[*]}
worker/mayor only: claim <worker> <class> | beat <worker> <status> | escalate <id> <why> | spawn <name> | ensure | merge <id> | ship | ci | shots <id>
EOF
}

c="${1:-}"; shift || true
case "$c" in
  new|claim|move|note|escalate|beat|status|spawn|ensure|up|merge|ship|ci|shots|report|wlog|calls|down) "cmd_$c" "$@" ;;
  *) usage ;;
esac
