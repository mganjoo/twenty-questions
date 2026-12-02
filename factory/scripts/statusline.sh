#!/usr/bin/env bash
# Status line for factory sessions (set via --settings in factory.sh launch).
# Claude Code pipes session JSON here, including plan usage (rate_limits), which is not
# exposed anywhere else. Save the latest copy for `factory.sh status` / `report`, print a short line.
out="$(dirname "$0")/../state/workers/usage.json"
json=$(cat)
# Only sessions that already have plan data (it appears after their first API response) overwrite it.
[[ "$json" == *'"rate_limits"'* ]] && printf '%s' "$json" >"$out.$$" && mv "$out.$$" "$out"
jq -r '"\(.model.display_name) | plan 5h \(.rate_limits.five_hour.used_percentage // "-")% · 7d \(.rate_limits.seven_day.used_percentage // "-")%"' <<<"$json" 2>/dev/null
