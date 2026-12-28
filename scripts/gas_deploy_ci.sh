#!/usr/bin/env bash
# gas_deploy_ci.sh — CI helper for .github/workflows/deploy-gas.yml.
#
# Mirrors deploy.sh (SparkCore library first, then container-bound projects,
# each via `clasp push --force`) but only for the targets that changed, and
# never creates new Apps Script projects (that stays a local deploy.sh step).
#
# Subcommands:
#   targets <base-sha|""> <head-sha> [selection]
#       Print deploy targets, one per line, `core` always first.
#       With a selection ("all", "core" or a projects/<name> directory), the
#       diff is ignored and the selection is validated against projects/*.
#       Without one, the changed directories between base and head are used.
#       An empty/unknown/unrelated base falls back to head's first parent.
#       If head is already contained in base (a newer commit was deployed),
#       nothing is printed so an older commit never overwrites a newer one.
#   gates <head-sha>
#       Quality gate: succeed only when every check run and commit status on
#       <head-sha> has passed (success, neutral or skipped). Fails at once on
#       any failed, cancelled or timed-out check; waits while checks are still
#       running, up to GATES_TIMEOUT seconds. Check runs named in
#       GATES_IGNORE_CHECK are ignored. Needs REPO and gh with a token that can
#       read checks and statuses.
#   push <target>...
#       Run `clasp push --force` for each target in order and append a status
#       table to $GITHUB_STEP_SUMMARY. If SparkCore fails, consumer projects
#       are not pushed. Exits non-zero if any target failed or was skipped.
#
# Environment:
#   CLASP             clasp binary (default: <repo>/node_modules/.bin/clasp)
#   GAS_DEPLOY_ROOT   repository root (default: parent of this script)
#   DEPLOY_MODE, DEPLOY_BASE, DEPLOY_HEAD  shown in the summary header only
#   GH                gh binary for `gates` (default: gh)
#   REPO              owner/name for `gates`
#   GATES_IGNORE_CHECK  check run names to ignore in `gates`, one per line (every
#                       job that runs `gates`, or they wait for each other, and
#                       repository housekeeping jobs)
#   GATES_TIMEOUT, GATES_INTERVAL  seconds to wait for running checks (600, 20)
set -euo pipefail

ROOT_DIR="${GAS_DEPLOY_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
CLASP="${CLASP:-$ROOT_DIR/node_modules/.bin/clasp}"
SUMMARY_FILE="${GITHUB_STEP_SUMMARY:-/dev/null}"
NAME_RE='^[a-z0-9][a-z0-9-]*$'

log() { printf '%s\n' "$*" >&2; }

list_projects() {
  local d
  for d in "$ROOT_DIR"/projects/*/; do
    [ -d "$d" ] || continue
    basename "$d"
  done
}

is_project() {
  local name="$1"
  [[ "$name" =~ $NAME_RE ]] && [ -d "$ROOT_DIR/projects/$name" ]
}

is_commit() {
  [ -n "$1" ] && git -C "$ROOT_DIR" cat-file -e "$1^{commit}" 2>/dev/null
}

cmd_targets() {
  local base="${1:-}" head="${2:-}" selection="${3:-}"

  if [ -n "$selection" ]; then
    case "$selection" in
      all)
        echo core
        list_projects
        ;;
      core)
        echo core
        ;;
      *)
        if ! is_project "$selection"; then
          log "::error::Unknown project '$selection'. Valid values: all, core, $(list_projects | paste -sd, - | sed 's/,/, /g')"
          return 2
        fi
        echo "$selection"
        ;;
    esac
    return 0
  fi

  if ! is_commit "$head"; then
    log "::error::Head commit '$head' is not available in this checkout."
    return 2
  fi

  if is_commit "$base" && git -C "$ROOT_DIR" merge-base --is-ancestor "$head" "$base"; then
    log "::notice::$head is already included in the last deployed commit $base; nothing to deploy."
    return 0
  fi

  if ! is_commit "$base" || ! git -C "$ROOT_DIR" merge-base --is-ancestor "$base" "$head"; then
    if [ -n "$base" ]; then
      log "::warning::Previous deployed commit '$base' is unknown or not an ancestor of $head; diffing against the parent commit instead."
    else
      log "No previous deployed commit found; diffing against the parent commit."
    fi
    if git -C "$ROOT_DIR" rev-parse --verify --quiet "$head^1" >/dev/null; then
      base="$(git -C "$ROOT_DIR" rev-parse "$head^1")"
    else
      log "Head has no parent; deploying everything."
      cmd_targets "" "" all
      return 0
    fi
  fi

  local changed
  changed="$(git -C "$ROOT_DIR" diff --name-only "$base" "$head" -- core projects)"

  if grep -q '^core/' <<<"$changed"; then
    echo core
  fi

  local name
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    if is_project "$name"; then
      echo "$name"
    else
      log "Skipping projects/$name: directory removed or not a valid project name."
    fi
  done < <(grep -E '^projects/[^/]+/' <<<"$changed" | cut -d/ -f2 | sort -u)
}

# Prints one line per check run and commit status: "<kind>\t<name>\t<state>",
# where state is pass, pending or fail.
collect_gates() {
  local sha="$1" gh="${GH:-gh}"
  "$gh" api "repos/$REPO/commits/$sha/check-runs?filter=latest&per_page=100" --paginate \
    --jq '.check_runs[] | ["check", .name, (if .status != "completed" then "pending"
          elif (.conclusion == "success" or .conclusion == "neutral" or .conclusion == "skipped") then "pass"
          else "fail" end)] | @tsv' || return 1
  "$gh" api "repos/$REPO/commits/$sha/status?per_page=100" --paginate \
    --jq '.statuses[] | ["status", .context, (if .state == "success" then "pass"
          elif .state == "pending" then "pending" else "fail" end)] | @tsv' || return 1
}

cmd_gates() {
  local sha="${1:-}" timeout="${GATES_TIMEOUT:-600}" interval="${GATES_INTERVAL:-20}"
  local ignore="${GATES_IGNORE_CHECK:-}" started="$SECONDS" lines kind name state
  if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    log "::error::gates needs a full 40-character commit SHA, got '$sha'."
    return 2
  fi
  if [ -z "${REPO:-}" ]; then
    log "::error::gates needs REPO (owner/name)."
    return 2
  fi

  while :; do
    if ! lines="$(collect_gates "$sha")"; then
      log "::error::Could not read the checks for $sha; refusing to deploy."
      return 1
    fi
    local passed=0 pending=() failed=()
    while IFS=$'\t' read -r kind name state; do
      [ -n "$kind" ] || continue
      if [ "$kind" = check ] && [ -n "$ignore" ] && grep -Fxq -- "$name" <<<"$ignore"; then
        continue
      fi
      case "$state" in
        pass) passed=$((passed + 1)) ;;
        pending) pending+=("$kind: $name") ;;
        *) failed+=("$kind: $name") ;;
      esac
    done <<<"$lines"

    if [ "${#failed[@]}" -gt 0 ]; then
      log "::error::Not deploying $sha: ${#failed[@]} quality gate(s) did not pass."
      printf '  failed  %s\n' "${failed[@]}" >&2
      return 1
    fi
    if [ "${#pending[@]}" -eq 0 ]; then
      if [ "$passed" -eq 0 ]; then
        log "::error::Not deploying $sha: no checks or statuses were reported for it."
        return 1
      fi
      log "All $passed quality gate(s) on $sha passed."
      return 0
    fi
    if [ $((SECONDS - started)) -ge "$timeout" ]; then
      log "::error::Not deploying $sha: ${#pending[@]} quality gate(s) still running after ${timeout}s."
      printf '  running %s\n' "${pending[@]}" >&2
      return 1
    fi
    log "Waiting for ${#pending[@]} quality gate(s) on $sha: ${pending[*]}"
    sleep "$interval"
  done
}

has_script_id() {
  grep -Eq '"scriptId"[[:space:]]*:[[:space:]]*"[^"]+"' "$1/.clasp.json" 2>/dev/null
}

summary() { printf '%s\n' "$*" >>"$SUMMARY_FILE"; }

cmd_push() {
  local failures=0 core_failed=0 target dir label result detail

  summary "### Apps Script deployment"
  summary ""
  summary "Mode: \`${DEPLOY_MODE:-manual}\` · Base: \`${DEPLOY_BASE:-n/a}\` · Head: \`${DEPLOY_HEAD:-n/a}\`"
  summary ""

  if [ "$#" -eq 0 ]; then
    summary "No changes under \`core/\` or \`projects/\`; nothing was pushed."
    return 0
  fi

  summary "| Target | Directory | Result | Detail |"
  summary "| :--- | :--- | :--- | :--- |"

  for target in "$@"; do
    if [ "$target" = core ]; then
      dir="core"
      label="SparkCore (library)"
    elif is_project "$target"; then
      dir="projects/$target"
      label="$target"
    else
      summary "| \`$target\` | — | ❌ failed | not a valid target |"
      failures=$((failures + 1))
      continue
    fi

    if [ "$target" != core ] && [ "$core_failed" -eq 1 ]; then
      summary "| $label | \`$dir\` | ⏭️ skipped | SparkCore push failed; consumers not pushed |"
      failures=$((failures + 1))
      continue
    fi

    if ! has_script_id "$ROOT_DIR/$dir"; then
      result="❌ failed"
      detail="no scriptId in .clasp.json (create it locally with deploy.sh)"
    else
      echo "::group::clasp push --force ($dir)"
      if (cd "$ROOT_DIR/$dir" && "$CLASP" push --force); then
        result="✅ pushed"
        detail="clasp push --force"
      else
        result="❌ failed"
        detail="clasp push exited non-zero; see job log"
      fi
      echo "::endgroup::"
    fi

    summary "| $label | \`$dir\` | $result | $detail |"
    if [ "$result" != "✅ pushed" ]; then
      failures=$((failures + 1))
      if [ "$target" = core ]; then
        core_failed=1
      fi
    fi
  done

  if [ "$failures" -gt 0 ]; then
    log "::error::$failures Apps Script target(s) failed or were skipped."
    return 1
  fi
}

main() {
  local cmd="${1:-}"
  shift || true
  case "$cmd" in
    targets) cmd_targets "$@" ;;
    gates) cmd_gates "$@" ;;
    push) cmd_push "$@" ;;
    *)
      log "usage: $0 targets <base> <head> [selection] | gates <head-sha> | push <target>..."
      return 2
      ;;
  esac
}

main "$@"
