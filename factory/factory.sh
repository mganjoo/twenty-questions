#!/usr/bin/env bash
# Software factory CLI: tickets as markdown files, status = folder.
# Works from the main checkout or any worker worktree; always operates on the
# main checkout's factory/state/ (runtime state is gitignored and shared by absolute path).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && cd "$(git rev-parse --git-common-dir)/.." && pwd)"
F="$ROOT/factory"
SCRIPTS="$F/scripts"
STATE="$F/state"
T="$STATE/tickets"
W="$STATE/workers"
H="$STATE/history"
STATES=(draft inbox ready doing review blocked done)
SESSION=factory
ACTOR="${FACTORY_ACTOR:-${USER:-someone}}"
STALE_MIN=30
MAYOR_RUNNER="${FACTORY_MAYOR_RUNNER:-claude}"
MAYOR_MODEL="${FACTORY_MAYOR_MODEL:-opus}"

mkdir -p "$W" "$H" "$STATE/shots" "$ROOT/.worktrees"
for s in "${STATES[@]}"; do mkdir -p "$T/$s"; done

die() { echo "factory: $*" >&2; exit 1; }
valid_id() { [[ "${1:-}" =~ ^[0-9]+$ ]] || die "bad ticket id: ${1:-}"; }
now() { date '+%Y-%m-%d %H:%M'; }
ev() { # event [key=value ...] -> one JSON line in state/history/events.jsonl (kept forever, for analysis)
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
  valid_id "${1:-}"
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
  local line; line=$(grep '"event": "spawned"' "$H/events.jsonl" 2>/dev/null | grep "\"worker\": \"$1\"" | tail -1 || true)
  [[ -n "$line" ]] || return 0
  local tr; tr=$(sed -n 's/.*"transcript": "\([^"]*\)".*/\1/p' <<<"$line")
  local log; log=$(sed -n 's/.*"log": "\([^"]*\)".*/\1/p' <<<"$line")
  if [[ -z "$tr" && -n "$log" && -f "$log" ]]; then
    local cid; cid=$(sed -n 's/.*Created conversation \([0-9a-f-]\{36\}\).*/\1/p' "$log" | head -1)
    [[ -n "$cid" ]] && tr="$HOME/.gemini/antigravity-cli/brain/$cid/.system_generated/logs/transcript.jsonl"
  fi
  if [[ -n "$tr" && -f "$tr" ]]; then echo $(( ($(date +%s) - $(stat -f %m "$tr")) / 60 ))
  elif [[ -n "$log" && -f "$log" ]]; then echo $(( ($(date +%s) - $(stat -f %m "$log")) / 60 ))
  else  # no transcript yet (e.g. hung at startup): count from the spawn
    local ts; ts=$(sed -n 's/.*"ts": "\([^"]\{19\}\).*/\1/p' <<<"$line")
    [[ -n "$ts" ]] && echo $(( ($(date +%s) - $(date -j -f '%Y-%m-%dT%H:%M:%S' "$ts" +%s)) / 60 ))
  fi
  return 0
}
wake() { # [mayor] : run ensure now, in the background; "mayor" also flags work for the mayor
  [[ "${1:-}" == mayor ]] && touch "$W/.mayor-wanted"
  # Run it under the tmux server, not as a child of the caller: agents' shells kill their
  # background processes when a command ends, which used to leave ensure's lock behind.
  tmux run-shell -b "FACTORY_ACTOR=ensure '$F/factory.sh' ensure >/dev/null 2>&1" 2>/dev/null ||
    (FACTORY_ACTOR=ensure "$F/factory.sh" ensure >/dev/null 2>&1 &)
}

state_snapshot() { # msg [push] : best-effort commit (and optional push) of factory/state/ if it is its own git repo
  [[ "$(git -C "$STATE" rev-parse --show-toplevel 2>/dev/null)" == "$STATE" ]] || return 0
  local msg="${1:-snapshot}" push="${2:-}" lock="$W/.state-git.lock" i=0
  [[ -d "$lock" && -n "$(find "$lock" -maxdepth 0 -mmin +2 2>/dev/null)" ]] && rmdir "$lock" 2>/dev/null || true
  while ! mkdir "$lock" 2>/dev/null; do
    (( ++i >= 30 )) && return 0   # never block queue operations on a stuck lock
    sleep 0.1
  done
  (
    trap "rmdir '$lock' 2>/dev/null || true" EXIT
    git -C "$STATE" add -A >/dev/null 2>&1 || exit 0
    if ! git -C "$STATE" diff --cached --quiet 2>/dev/null; then
      git -C "$STATE" commit -q -m "$msg" >/dev/null 2>&1 || true
    fi
    if [[ "$push" == push ]] && git -C "$STATE" rev-parse -q --verify '@{u}' >/dev/null 2>&1; then
      if (( $(git -C "$STATE" rev-list --count '@{u}..HEAD' 2>/dev/null || echo 0) > 0 )); then
        git -C "$STATE" push -q >/dev/null 2>&1 || true
      fi
    fi
  ) || true
}

cmd_new() { # title [class]
  local title="${1:?title}" class="${2:-}"
  local slug; slug=$(echo "$title" | tr 'A-Z' 'a-z' | tr -cs 'a-z0-9' '-' | sed 's/^-//;s/-$//' | cut -c1-40)
  while :; do
    local max; max=$(ls "$T"/*/ 2>/dev/null | grep -oE '^[0-9]{4}' | sort -n | tail -1 || true)
    local id; id=$(printf '%04d' $((10#${max:-0} + 1)))
    local p="$T/draft/$id-$slug.md"
    if (set -o noclobber; ID=$id TITLE=$title CLASS=$class BY=$ACTOR DATE=$(now) \
          perl -pe 's/\@(ID|TITLE|CLASS|BY|DATE)\@/$ENV{$1}/g' "$F/prompts/ticket.md" >"$p") 2>/dev/null; then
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
      state_snapshot "claim $(tid "$f") ($who)"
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
  state_snapshot "move $(tid "$p") $from -> $s"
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
  echo; python3 "$SCRIPTS/report.py" "$H/events.jsonl" --brief
  echo; echo "sessions (tmux session '$SESSION'):"
  local live; live=$(running)
  printf '  %-13s %-6s %-6s %-18s %-6s %s\n' watchdog "" "" "" "$(grep -qx watchdog <<<"$live" && echo up || echo DOWN)" ""
  local ma; ma=$(transcript_age mayor)
  printf '  %-13s %-6s %-6s %-18s %-6s %s\n' mayor opus "$MAYOR_RUNNER" "$MAYOR_MODEL" "$(grep -qx mayor <<<"$live" && echo awake || echo asleep)" "${ma:+last active ${ma}m ago}"
  # Liveness = age of the worker's transcript, which updates with every message it sends.
  local name class runner model
  while read -r name class runner model _; do
    [[ -z "$name" || "$name" == \#* ]] && continue
    local age holding="" flag="" awake=""; age=$(transcript_age "$name")
    grep -qx "$name" <<<"$live" && awake=1
    holding=$(grep -l "^assignee: $name$" "$T"/doing/*.md 2>/dev/null | head -1 || true)
    [[ ( -n "$holding" || -n "$awake" ) && -n "$age" && "$age" -ge "$STALE_MIN" ]] && flag=" STALE"
    printf '  %-13s %-6s %-6s %-18s %-6s %s%s\n' "$name" "$class" "$runner" "$model" "$([[ -n "$awake" ]] && echo awake || echo asleep)" \
      "${age:+last active ${age}m ago}${holding:+, on $(tid "$holding")}" "$flag"
  done <"$F/pool.txt"
}

claude_settings() { # name -> compact JSON for `claude --settings`
  python3 - "$SCRIPTS/statusline.sh" "$F/factory.sh" "$1" <<'PYSET'
import json, sys
statusline, cli, name = sys.argv[1:]
print(json.dumps({
    "statusLine": {"type": "command", "command": statusline, "refreshInterval": 60},
    "permissions": {"allow": [f"Bash({cli} sleep {name})"]},
}, separators=(",", ":")))
PYSET
}

launch() { # name class runner model cwd prompt-file first-message [port]
  local name=$1 class=$2 runner=$3 model=$4 cwd=$5 pfile=$6 first=$7 port=${8:-}
  mkdir -p "$W/$name"
  local pout="$W/$name/prompt.md"
  sed -e "s|@NAME@|$name|g" -e "s|@CLASS@|$class|g" -e "s|@RUNNER@|$runner|g" -e "s|@MODEL@|$model|g" \
      -e "s|@CLI@|$F/factory.sh|g" -e "s|@ROOT@|$ROOT|g" -e "s|@F@|$F|g" \
      -e "s|@SCRIPTS@|$SCRIPTS|g" -e "s|@STATE@|$STATE|g" -e "s|@PORT@|$port|g" "$pfile" >|"$pout"
  local sid; sid=$(uuidgen | tr 'A-Z' 'a-z')
  local q=""
  case "$runner" in
    claude)
      local settings; settings=$(claude_settings "$name")
      local cmd=(env FACTORY_ACTOR="$name" claude --model "$model" --permission-mode auto -n "$name"
                 --session-id "$sid"
                 --settings "$settings")
      # The mayor is reachable from the Claude app / claude.ai, so Milind can answer it in chat.
      [[ "$name" == mayor ]] && cmd+=(--remote-control "twenty-questions mayor")
      # Workers run in a worktree; grant only tickets, screenshots and this worker's own
      # directory (never factory.sh, pool.txt, prompts or other workers' state).
      [[ "$name" != mayor ]] && cmd+=(--add-dir "$T" --add-dir "$STATE/shots" --add-dir "$W/$name")
      # Every worker instance is recorded so its work can be analyzed later (factory.sh report).
      ev spawned worker="$name" class="$class" runner=claude model="$model" session="$sid" cwd="$cwd" port="$port" \
         transcript="$HOME/.claude/projects/$(echo "$cwd" | tr '/.' '--')/$sid.jsonl" \
         prompt="$(basename "$pfile")" prompt_sha="$(git -C "$ROOT" hash-object "$pfile")" main="$(git -C "$ROOT" rev-parse --short main)"
      q="$(printf '%q ' "${cmd[@]}")--append-system-prompt \"\$(cat $(printf '%q' "$pout"))\" -- $(printf '%q' "$first")"
      # Log in with a long-lived token (from `claude setup-token`) when there is one, so new sessions
      # never read the macOS keychain, which blocks while the Mac is locked. Read at start, never in argv.
      local tok="$HOME/.config/claude-factory/oauth-token"
      [[ -s "$tok" ]] && q="CLAUDE_CODE_OAUTH_TOKEN=\$(cat '$tok') exec $q"
      ;;
    agy)
      mkdir -p "$W/$name/sessions"
      local log="$W/$name/sessions/$sid.log"
      printf '\n\n---\n\n%s\n' "$first" >>"$pout"
      # --mode auto isn't enabled on all accounts (falls back to interactive prompts), so unattended
      # tmux workers run with --dangerously-skip-permissions instead.
      local cmd=(env FACTORY_ACTOR="$name" agy --model "$model" --dangerously-skip-permissions --log-file "$log")
      [[ "$name" == mayor ]] && cmd+=(--remote-control)
      [[ "$name" != mayor ]] && cmd+=(--add-dir "$T" --add-dir "$STATE/shots" --add-dir "$W/$name")
      ev spawned worker="$name" class="$class" runner=agy model="$model" session="$sid" cwd="$cwd" port="$port" \
         log="$log" prompt="$(basename "$pfile")" prompt_sha="$(git -C "$ROOT" hash-object "$pfile")" main="$(git -C "$ROOT" rev-parse --short main)"
      q="exec $(printf '%q ' "${cmd[@]}")-i=\"\$(cat $(printf '%q' "$pout"))\""
      ;;
    *)
      die "unknown runner '$runner' for $name"
      ;;
  esac
  if tmux has-session -t "$SESSION" 2>/dev/null; then
    tmux new-window -d -t "$SESSION" -n "$name" -c "$cwd" "$q"
  else
    tmux new-session -d -s "$SESSION" -n "$name" -c "$cwd" "$q"
  fi
}

# Dev keys for real local games: optional local hook outside factory/ (so workers can't edit it)
# that prints KEY=VALUE lines for the worktree's .dev.vars (gitignored, 0600, replaced atomically
# so a worker-planted symlink cannot be written through). Workers never read .dev.vars.
dev_vars() { # name worktree
  local hook="${FACTORY_DEV_VARS_CMD:-$HOME/.config/twenty-questions/dev-vars.sh}"
  [[ -e "$hook" ]] || return 0
  if [[ ! -x "$hook" ]]; then
    ev dev_keys_failed worker="$1" reason=not_executable
    return 0
  fi
  local out
  out=$("$hook") && [[ -n "$out" ]] || { ev dev_keys_failed worker="$1"; return 0; }
  local tmp
  tmp=$(umask 077; mktemp "$2/.dev.vars.XXXXXX") || { ev dev_keys_failed worker="$1"; return 0; }
  # Remove any worker-planted symlink or directory at .dev.vars so mv never drops secrets inside it.
  [[ -L "$2/.dev.vars" || -d "$2/.dev.vars" ]] && rm -rf "$2/.dev.vars"
  if (umask 077; printf '%s\n' "$out" >"$tmp") && mv -f "$tmp" "$2/.dev.vars"; then
    return 0
  fi
  rm -f "$tmp"
  ev dev_keys_failed worker="$1"
}

cmd_spawn() { # name (class, runner, model, port from pool.txt)
  local name="${1:?name}"
  local row; row=$(awk -v n="$name" '$1==n{print $2, $3, $4, $5}' "$F/pool.txt")
  [[ -n "$row" ]] || die "$name not in pool.txt"
  local class runner model port
  read -r class runner model port <<<"$row"
  grep -qx "$name" <<<"$(running)" && { echo "$name already running"; return; }
  local wt="$ROOT/.worktrees/$name"
  if [[ ! -d "$wt" ]]; then
    git -C "$ROOT" worktree add -q --detach "$wt" main
    (cd "$wt" && pnpm install --frozen-lockfile --silent)
  fi
  mkdir -p "$W/$name"
  dev_vars "$name" "$wt"
  launch "$name" "$class" "$runner" "$model" "$wt" "$F/prompts/worker.md" "You're awake. Read your notebook, then work as described in your system prompt." "$port"
}

cmd_ensure() { # start whatever in the roster (mayor + pool.txt) isn't running; idempotent
  local lock="$W/.ensure.lock"   # one ensure at a time (the watchdog and a human can race)
  [[ -d "$lock" && -n "$(find "$lock" -maxdepth 0 -mmin +2)" ]] && rmdir "$lock"
  mkdir "$lock" 2>/dev/null || return 0
  trap "rmdir '$lock' 2>/dev/null" EXIT   # expanded now: $lock is local
  _ensure
}
_ensure() {
  local live name class runner model age; live=$(running)
  # An awake session that has been silent for STALE_MIN is hung (at startup, mid-ticket, or idling
  # at its prompt): close it, and the passes below wake it fresh if there's work. Tickets, branches
  # and notebooks carry the state. For the mayor, only restart when inbox/ or review/ has work.
  while read -r name class runner model _; do
    [[ -z "$name" || "$name" == \#* ]] && continue
    grep -qx "$name" <<<"$live" || continue
    if [[ "$name" == mayor ]]; then
      compgen -G "$T/inbox/*.md" >/dev/null || compgen -G "$T/review/*.md" >/dev/null || continue
    fi
    age=$(transcript_age "$name")
    if [[ -n "$age" && "$age" -ge "$STALE_MIN" ]]; then
      tmux kill-window -t "$SESSION:$name"; ev restarted worker="$name" reason="silent ${age}m"
    fi
  done < <(echo "mayor opus $MAYOR_RUNNER $MAYOR_MODEL"; cat "$F/pool.txt")
  live=$(running)
  # The mayor sleeps too. Wake it when something was flagged for it (filed, handed in, blocked)
  # or when inbox/review has files (catches tickets dropped in by hand).
  if grep -qx mayor <<<"$live"; then
    rm -f "$W/.mayor-wanted"   # awake: it re-checks the queue before sleeping
  elif [[ -e "$W/.mayor-wanted" ]] || compgen -G "$T/inbox/*.md" >/dev/null || compgen -G "$T/review/*.md" >/dev/null; then
    rm -f "$W/.mayor-wanted"; mkdir -p "$W/mayor"
    launch mayor opus "$MAYOR_RUNNER" "$MAYOR_MODEL" "$ROOT" "$F/prompts/mayor.md" "You're awake. Read your notebook, then work as described in your system prompt."
  fi
  # Workers sleep when there's nothing for them. Wake one if it died holding a ticket, or if its
  # class has more claimable tickets than it has awake workers without a ticket.
  local f
  declare -A want=()
  for f in "$T"/ready/*.md; do
    [[ -e "$f" ]] && claimable "$f" && want[$(field "$f" class)]=$(( ${want[$(field "$f" class)]:-0} + 1 ))
  done
  while read -r name class _; do   # awake workers without a ticket will claim first
    [[ -z "$name" || "$name" == \#* ]] && continue
    grep -qx "$name" <<<"$live" && ! grep -q "^assignee: $name$" "$T"/doing/*.md 2>/dev/null &&
      want[$class]=$(( ${want[$class]:-0} - 1 ))
  done <"$F/pool.txt"
  while read -r -u 3 name class _; do   # fd 3: spawn runs pnpm/tmux, which must not eat the loop's input
    [[ -z "$name" || "$name" == \#* ]] && continue
    grep -qx "$name" <<<"$live" && continue
    if grep -q "^assignee: $name$" "$T"/doing/*.md 2>/dev/null; then cmd_spawn "$name"
    elif (( ${want[$class]:-0} > 0 )); then cmd_spawn "$name"; want[$class]=$(( want[$class] - 1 ))
    fi
  done 3<"$F/pool.txt"
  state_snapshot "sync state ($ACTOR)" push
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
  valid_id "${1:-}"
  local id; id=$(printf '%04d' "$((10#$1))"); local br="t/$id" mw="$ROOT/.worktrees/merge"
  if ! git -C "$ROOT" rev-parse -q --verify "$br" >/dev/null; then  # no code change: nothing to merge
    ev merged ticket="$id" sha="" commits=0 lines=0
    cmd_move "$id" done "closed (no code change)"
    state_snapshot "merge $id" push
    echo "closed $id (no branch)"; return
  fi
  if [[ ! -d "$mw" ]]; then
    git -C "$ROOT" worktree add -q --detach "$mw" main
    (cd "$mw" && pnpm install --frozen-lockfile --silent)
  fi
  cd "$mw"
  git checkout -q --detach "$br"
  if ! git rebase -q main; then git rebase --abort; ev merge_failed ticket="$id" reason=conflict; echo "CONFLICT rebasing $br onto main"; exit 2; fi
  git diff --quiet main HEAD -- pnpm-lock.yaml || pnpm install --frozen-lockfile --silent
  if ! { pnpm -s test && pnpm -s typecheck; } >"$W/merge-$id.out" 2>&1; then
    ev merge_failed ticket="$id" reason=checks
    tail -40 "$W/merge-$id.out"; echo "CHECKS FAILED for $br (full output: $W/merge-$id.out)"; exit 3
  fi
  local head; head=$(git rev-parse HEAD)
  git checkout -q --detach main
  git -C "$ROOT" merge -q --ff-only "$head" || { echo "fast-forward of main failed (main checkout dirty or moved?)"; exit 4; }
  git -C "$ROOT" branch -q -D "$br" || true
  ev merged ticket="$id" sha="$(git -C "$ROOT" rev-parse --short HEAD)" \
     commits="$(git -C "$ROOT" rev-list --count "$(git -C "$ROOT" rev-parse HEAD@{1})..HEAD")" \
     lines="$(git -C "$ROOT" diff --shortstat HEAD@{1} HEAD | tr -d ',' | awk '{print $4+$6}')"
  rm -f "$W/merge-$id.out"
  cmd_move "$id" done "merged to main as $(git -C "$ROOT" rev-parse --short HEAD)"
  state_snapshot "merge $id" push
  echo "merged $br"
}

cmd_preview() { # id [slug] : rebase t/<id> onto main, test, force-push to origin preview/<slug>
  valid_id "${1:-}"
  local id; id=$(printf '%04d' "$((10#$1))"); local br="t/$id" mw="$ROOT/.worktrees/merge"
  local raw="${2:-t-$id}"; raw="${raw#preview/}"
  local slug; slug=$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9-]+/-/g; s/-+/-/g; s/^-+//; s/-+$//' | cut -c1-28 | sed -E 's/-+$//')
  [[ -n "$slug" ]] || die "bad preview slug: ${2:-}"
  local pbr="preview/$slug"
  git -C "$ROOT" rev-parse -q --verify "$br" >/dev/null || die "no branch $br to preview"
  if [[ ! -d "$mw" ]]; then
    git -C "$ROOT" worktree add -q --detach "$mw" main
    (cd "$mw" && pnpm install --frozen-lockfile --silent)
  fi
  cd "$mw"
  git checkout -q --detach "$br"
  if ! git rebase -q main; then git rebase --abort; ev preview_failed ticket="$id" reason=conflict; echo "CONFLICT rebasing $br onto main"; exit 2; fi
  git diff --quiet main HEAD -- pnpm-lock.yaml || pnpm install --frozen-lockfile --silent
  if ! { pnpm -s test && pnpm -s typecheck; } >"$W/preview-$id.out" 2>&1; then
    ev preview_failed ticket="$id" reason=checks
    tail -40 "$W/preview-$id.out"; echo "CHECKS FAILED for $br (full output: $W/preview-$id.out)"; exit 3
  fi
  local head short; head=$(git rev-parse HEAD); short=$(git rev-parse --short HEAD)
  git checkout -q --detach main
  git -C "$ROOT" push -q --force origin "$head:refs/heads/$pbr" || die "failed to push $pbr"
  rm -f "$W/preview-$id.out"
  ev previewed ticket="$id" branch="$pbr" slug="$slug" sha="$short"
  state_snapshot "preview $id ($pbr)" push
  echo "previewed $pbr $short"
}

cmd_sleep() { # name : close this session's own tmux window (refuses other targets)
  local name="${1:?name}"
  [[ "$name" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "bad session name: $name"
  [[ "$name" == "${FACTORY_ACTOR:-}" ]] || die "refusing to sleep '$name' (FACTORY_ACTOR='${FACTORY_ACTOR:-}')"
  [[ "$name" == mayor ]] || awk -v n="$name" '!/^#/ && $1==n{f=1} END{exit !f}' "$F/pool.txt" || die "$name not in pool.txt"
  ev slept worker="$name"
  tmux kill-window -t "=$SESSION:=$name"
}

cmd_report() { python3 "$SCRIPTS/report.py" "$H/events.jsonl" "$@"; }

cmd_down() { tmux kill-session -t "$SESSION" 2>/dev/null || echo "not running"; }

usage() {
  cat <<EOF
factory.sh up                        start the watchdog; the mayor and workers wake when there's work for them
factory.sh down                      stop everything
factory.sh status                    tickets by state, sessions and who's on what
factory.sh report [--since D]        per-worker / per-model effectiveness and tokens
factory.sh new "<title>" [class]     start a ticket in draft/ (fresh id); write it, then \`move <id> inbox\` to submit
factory.sh move <id> <state> [note]  change a ticket's state (recorded for report); states: ${STATES[*]}
factory.sh claim <worker> <class>    workers: take the next ready ticket whose dependencies are done and whose touches don't overlap work in progress
factory.sh sleep <name>              sessions: close your own tmux window to go back to sleep (requires FACTORY_ACTOR=<name>)
factory.sh merge <id>                mayor: rebase, test, fast-forward main (closes no-code tickets)
factory.sh preview <id> [slug]       mayor: rebase, test, force-push to preview/<slug> (leaves main untouched)
EOF
}

c="${1:-}"; shift || true
case "$c" in
  new|claim|move|status|spawn|ensure|up|sleep|merge|preview|report|down) "cmd_$c" "$@" ;;
  *) usage ;;
esac
