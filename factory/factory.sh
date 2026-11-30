#!/usr/bin/env bash
# Software factory CLI: tickets as markdown files, status = folder.
# Works from the main checkout or any worker worktree; always operates on the
# main checkout's factory/ (tickets are gitignored and shared by absolute path).
set -euo pipefail

ROOT="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)"
F="$ROOT/factory"
T="$F/tickets"
STATES=(draft inbox ready doing review blocked done)
SESSION=factory
ACTOR="${FACTORY_ACTOR:-${USER:-someone}}"
STALE_MIN=30

mkdir -p "$F/workers" "$ROOT/.worktrees"
for s in "${STATES[@]}"; do mkdir -p "$T/$s"; done

die() { echo "factory: $*" >&2; exit 1; }
now() { date '+%Y-%m-%d %H:%M'; }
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

transcript_age() { # name -> minutes since that session last wrote to its transcript (empty if unknown)
  local tr
  tr=$(grep '"event": "spawned"' "$H/events.jsonl" 2>/dev/null | grep "\"worker\": \"$1\"" | tail -1 | sed -n 's/.*"transcript": "\([^"]*\)".*/\1/p' || true)
  if [[ -f "$tr" ]]; then echo $(( ($(date +%s) - $(stat -f %m "$tr")) / 60 ))
  else  # no transcript yet (e.g. hung at startup): count from the spawn
    local ts; ts=$(grep '"event": "spawned"' "$H/events.jsonl" 2>/dev/null | grep "\"worker\": \"$1\"" | tail -1 | sed -n 's/.*"ts": "\([^"]\{19\}\).*/\1/p' || true)
    [[ -n "$ts" ]] && echo $(( ($(date +%s) - $(date -j -f '%Y-%m-%dT%H:%M:%S' "$ts" +%s)) / 60 ))
  fi
  return 0
}
wake() { # [mayor] : run ensure now, in the background; "mayor" also flags work for the mayor
  [[ "${1:-}" == mayor ]] && touch "$F/workers/.mayor-wanted"
  # Run it under the tmux server, not as a child of the caller: agents' shells kill their
  # background processes when a command ends, which used to leave ensure's lock behind.
  tmux run-shell -b "FACTORY_ACTOR=ensure '$F/factory.sh' ensure >/dev/null 2>&1" 2>/dev/null ||
    (FACTORY_ACTOR=ensure "$F/factory.sh" ensure >/dev/null 2>&1 &)
}

cmd_new() { # title [class]
  local title="${1:?title}" class="${2:-}"
  local slug; slug=$(echo "$title" | tr 'A-Z' 'a-z' | tr -cs 'a-z0-9' '-' | sed 's/^-//;s/-$//' | cut -c1-40)
  while :; do
    local max; max=$(ls "$T"/*/ 2>/dev/null | grep -oE '^[0-9]{4}' | sort -n | tail -1 || true)
    local id; id=$(printf '%04d' $((10#${max:-0} + 1)))
    local p="$T/draft/$id-$slug.md"
    if (set -o noclobber; ID=$id TITLE=$title CLASS=$class BY=$ACTOR DATE=$(now) \
          perl -pe 's/\@(ID|TITLE|CLASS|BY|DATE)\@/$ENV{$1}/g' "$F/TEMPLATE.md" >"$p") 2>/dev/null; then
      ev filed ticket="$id" title="$title"; echo "$p"; return
    fi
  done
}

deps_done() { # ticket -> success if every depends_on id is in done/
  local d
  for d in $(field "$1" depends_on | grep -oE '[0-9]+' || true); do
    ls "$T"/done/"$(printf '%04d' "$((10#$d))")"-*.md >/dev/null 2>&1 || return 1
  done
}

touches() { # ticket -> its touches entries, one per line
  field "$1" touches | tr -d '[]"'"'" | tr ',' '\n' | sed 's/^ *//;s/ *$//' | grep -v '^$' || true
}
overlap() { # ticket -> id of a doing/review ticket whose touches overlap this one's, if any
  local f g a b
  for g in "$T"/doing/*.md "$T"/review/*.md; do
    [[ -e "$g" ]] || continue
    while read -r a; do while read -r b; do
      # globs match either way; a bare path also covers everything under it
      if [[ "$a" == $b || "$b" == $a || "$a" == "$b"/* || "$b" == "$a"/* ]]; then tid "$g"; return; fi
    done < <(touches "$g"); done < <(touches "$1")
  done
}
claimable() { deps_done "$1" && [[ -z "$(overlap "$1")" ]]; }

cmd_claim() { # worker class -> prints path of claimed ticket, exit 1 if none
  local who="${1:?worker}" class="${2:?class}"
  for f in $(ls "$T"/ready/*.md 2>/dev/null | sort); do
    [[ "$(field "$f" class)" == "$class" ]] || continue
    claimable "$f" || continue
    local dest="$T/doing/$(basename "$f")"
    if mv "$f" "$dest" 2>/dev/null; then   # rename is atomic: only one claimer wins
      set_field "$dest" assignee "$who"
      ACTOR=$who add_note "$dest" "claimed"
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
  case "$s" in ready|done) wake ;; inbox|review|blocked) wake mayor ;; esac   # done also frees overlaps
  return 0
}

running() { tmux list-windows -t "$SESSION" -F '#W' 2>/dev/null || true; }

cmd_status() {
  for s in "${STATES[@]}"; do
    local files=("$T/$s"/*.md); [[ -e "${files[0]}" ]] || files=()
    printf '%-8s %2d' "$s" "${#files[@]}"
    if [[ "$s" != done ]]; then
      for f in "${files[@]}"; do
        local a; a=$(field "$f" assignee)
        local w=""
        if [[ "$s" == ready ]]; then
          if ! deps_done "$f"; then w=" (waiting on $(field "$f" depends_on))"
          elif [[ -n "$(overlap "$f")" ]]; then w=" (overlaps $(overlap "$f"))"; fi
        fi
        printf '\n         %s [%s]%s%s' "$(basename "$f" .md)" "$(field "$f" class)" "${a:+ @$a}" "$w"
      done
    fi
    echo
  done
  echo; python3 "$F/report.py" "$H/events.jsonl" --brief
  echo; echo "sessions (tmux session '$SESSION'):"
  local live; live=$(running)
  printf '  %-13s %-6s %-6s %s\n' watchdog "" "$(grep -qx watchdog <<<"$live" && echo up || echo DOWN)" ""
  local ma; ma=$(transcript_age mayor)
  printf '  %-13s %-6s %-6s %s\n' mayor opus "$(grep -qx mayor <<<"$live" && echo awake || echo asleep)" "${ma:+last active ${ma}m ago}"
  # Liveness = age of the worker's transcript, which updates with every message it sends.
  local name model
  while read -r name model _; do
    [[ -z "$name" || "$name" == \#* ]] && continue
    local age holding="" flag=""; age=$(transcript_age "$name")
    holding=$(grep -l "^assignee: $name$" "$T"/doing/*.md 2>/dev/null | head -1 || true)
    [[ -n "$holding" && -n "$age" && "$age" -ge "$STALE_MIN" ]] && flag=" STALE"
    printf '  %-13s %-6s %-6s %s%s\n' "$name" "$model" "$(grep -qx "$name" <<<"$live" && echo awake || echo asleep)" \
      "${age:+last active ${age}m ago}${holding:+, on $(tid "$holding")}" "$flag"
  done <"$F/pool.txt"
}

launch() { # name model cwd prompt-file first-message [port]
  local name=$1 model=$2 cwd=$3 pfile=$4 first=$5 port=${6:-}
  local sys; sys="$(sed -e "s|@NAME@|$name|g" -e "s|@MODEL@|$model|g" -e "s|@CLASS@|$model|g" -e "s|@CLI@|$F/factory.sh|g" \
                        -e "s|@ROOT@|$ROOT|g" -e "s|@F@|$F|g" -e "s|@PORT@|$port|g" "$pfile")"
  local sid; sid=$(uuidgen | tr 'A-Z' 'a-z')
  local cmd=(env FACTORY_ACTOR="$name" claude --model "$model" --permission-mode auto -n "$name"
             --session-id "$sid" --append-system-prompt "$sys"
             --settings "{\"statusLine\":{\"type\":\"command\",\"command\":\"$F/statusline.sh\",\"refreshInterval\":60}}")
  # The mayor is reachable from the Claude app / claude.ai, so Milind can answer it in chat.
  [[ "$name" == mayor ]] && cmd+=(--remote-control "twenty-questions mayor")
  # Workers run in a worktree; factory/ (tickets, shots, notebooks) lives in the main checkout,
  # outside it. Without this, auto mode asks a human for every ticket and screenshot access.
  [[ "$name" != mayor ]] && cmd+=(--add-dir "$F")
  cmd+=(-- "$first")   # -- : --add-dir takes several values and would swallow the prompt
  # Every worker instance is recorded so its work can be analyzed later (factory.sh report).
  ev spawned worker="$name" model="$model" session="$sid" cwd="$cwd" port="$port" \
     transcript="$HOME/.claude/projects/$(echo "$cwd" | tr '/.' '--')/$sid.jsonl" \
     prompt="$(basename "$pfile")" prompt_sha="$(git -C "$ROOT" hash-object "$pfile")" main="$(git -C "$ROOT" rev-parse --short main)"
  local q; q=$(printf '%q ' "${cmd[@]}")
  # Log in with a long-lived token (from `claude setup-token`) when there is one, so new sessions
  # never read the macOS keychain, which blocks while the Mac is locked. Read at start, never in argv.
  local tok="$HOME/.config/claude-factory/oauth-token"
  [[ -s "$tok" ]] && q="CLAUDE_CODE_OAUTH_TOKEN=\$(cat '$tok') exec $q"
  if tmux has-session -t "$SESSION" 2>/dev/null; then
    tmux new-window -d -t "$SESSION" -n "$name" -c "$cwd" "$q"
  else
    tmux new-session -d -s "$SESSION" -n "$name" -c "$cwd" "$q"
  fi
}

# Dev keys for real local games: the OpenRouter and Jev playground keys from 1Password, written
# into the worktree's .dev.vars (gitignored) on every wake so rotations reach it. Workers never read it.
DEV_KEYS=(OPENROUTER_API_KEY=op://Vault/OpenRouter/credential
          JEV_API_KEY=op://Vault/Jev/credential)
dev_vars() { # name worktree
  local out; out=$(source ~/.config/factory/env.sh >/dev/null 2>&1
    for kv in "${DEV_KEYS[@]}"; do v=$(op read "${kv#*=}") && [[ -n "$v" ]] || exit 1; printf '%s=%s\n' "${kv%%=*}" "$v"; done) ||
    { ev dev_keys_failed worker="$1"; return 0; }   # no keys: the worker still runs, with error states only
  (umask 077; printf '%s\n' "$out" >"$2/.dev.vars")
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
  mkdir -p "$F/workers/$name"
  dev_vars "$name" "$wt"
  launch "$name" "$model" "$wt" "$F/prompts/worker.md" "You're awake. Read your notebook, then work as described in your system prompt." "$port"
}

cmd_ensure() { # start whatever in the roster (mayor + pool.txt) isn't running; idempotent
  local lock="$F/workers/.ensure.lock"   # one ensure at a time (the watchdog and a human can race)
  [[ -d "$lock" && -n "$(find "$lock" -maxdepth 0 -mmin +2)" ]] && rmdir "$lock"
  mkdir "$lock" 2>/dev/null || return 0
  trap "rmdir '$lock' 2>/dev/null" EXIT   # expanded now: $lock is local
  _ensure
}
_ensure() {
  local live name model age; live=$(running)
  # An awake session that has work but has been silent for STALE_MIN is hung (or idling at its
  # prompt): close it, and the passes below wake it fresh. Tickets, branches and notebooks carry
  # the state. A worker has work if it holds a ticket; the mayor if inbox/ or review/ has any.
  while read -r name model _; do
    [[ -z "$name" || "$name" == \#* ]] && continue
    grep -qx "$name" <<<"$live" || continue
    if [[ "$name" == mayor ]]; then
      compgen -G "$T/inbox/*.md" >/dev/null || compgen -G "$T/review/*.md" >/dev/null || continue
    else grep -q "^assignee: $name$" "$T"/doing/*.md 2>/dev/null || continue; fi
    age=$(transcript_age "$name")
    if [[ -n "$age" && "$age" -ge "$STALE_MIN" ]]; then
      tmux kill-window -t "$SESSION:$name"; ev restarted worker="$name" reason="silent ${age}m"
    fi
  done < <(echo "mayor opus"; cat "$F/pool.txt")
  live=$(running)
  # The mayor sleeps too. Wake it when something was flagged for it (filed, handed in, blocked)
  # or when inbox/review has files (catches tickets dropped in by hand).
  if grep -qx mayor <<<"$live"; then
    rm -f "$F/workers/.mayor-wanted"   # awake: it re-checks the queue before sleeping
  elif [[ -e "$F/workers/.mayor-wanted" ]] || compgen -G "$T/inbox/*.md" >/dev/null || compgen -G "$T/review/*.md" >/dev/null; then
    rm -f "$F/workers/.mayor-wanted"; mkdir -p "$F/workers/mayor"
    launch mayor opus "$ROOT" "$F/prompts/mayor.md" "You're awake. Read your notebook, then work as described in your system prompt."
  fi
  # Workers sleep when there's nothing for them. Wake one if it died holding a ticket, or if its
  # class has more claimable tickets than it has awake workers without a ticket.
  local f
  declare -A want=()
  for f in "$T"/ready/*.md; do
    [[ -e "$f" ]] && claimable "$f" && want[$(field "$f" class)]=$(( ${want[$(field "$f" class)]:-0} + 1 ))
  done
  while read -r name model _; do   # awake workers without a ticket will claim first
    [[ -z "$name" || "$name" == \#* ]] && continue
    grep -qx "$name" <<<"$live" && ! grep -q "^assignee: $name$" "$T"/doing/*.md 2>/dev/null &&
      want[$model]=$(( ${want[$model]:-0} - 1 ))
  done <"$F/pool.txt"
  while read -r -u 3 name model _; do   # fd 3: spawn runs pnpm/tmux, which must not eat the loop's input
    [[ -z "$name" || "$name" == \#* ]] && continue
    grep -qx "$name" <<<"$live" && continue
    if grep -q "^assignee: $name$" "$T"/doing/*.md 2>/dev/null; then cmd_spawn "$name"
    elif (( ${want[$model]:-0} > 0 )); then cmd_spawn "$name"; want[$model]=$(( want[$model] - 1 ))
    fi
  done 3<"$F/pool.txt"
}

cmd_up() { # start a watchdog that re-runs ensure every 5 minutes; ensure wakes whoever has work
  cmd_ensure
  local wd="while true; do FACTORY_ACTOR=watchdog '$F/factory.sh' ensure; sleep 300; done"
  if ! tmux has-session -t "$SESSION" 2>/dev/null; then  # nothing spawned (empty queue): the watchdog starts the session
    tmux new-session -d -s "$SESSION" -n watchdog -c "$ROOT" "$wd"
  elif ! grep -qx watchdog <<<"$(running)"; then
    tmux new-window -d -t "$SESSION" -n watchdog -c "$ROOT" "$wd"
  fi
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

cmd_report() { python3 "$F/report.py" "$H/events.jsonl" "$@"; }

cmd_down() { tmux kill-session -t "$SESSION" 2>/dev/null || echo "not running"; }

usage() {
  cat <<EOF
factory.sh up                        start the watchdog; the mayor and workers wake when there's work for them
factory.sh down                      stop everything
factory.sh status                    tickets by state, sessions and who's on what
factory.sh report [--since D]        per-worker / per-model effectiveness and tokens
factory.sh new "<title>" [class]     start a ticket in draft/ (fresh id); write it, then `move <id> inbox` to submit
factory.sh move <id> <state> [note]  change a ticket's state (recorded for report); states: ${STATES[*]}
factory.sh claim <worker> <class>    workers: take the next ready ticket whose dependencies are done and whose touches don't overlap work in progress
factory.sh merge <id>                mayor: rebase, test, fast-forward main (closes no-code tickets)
EOF
}

c="${1:-}"; shift || true
case "$c" in
  new|claim|move|status|spawn|ensure|up|merge|report|down) "cmd_$c" "$@" ;;
  *) usage ;;
esac
