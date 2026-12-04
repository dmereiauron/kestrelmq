#!/usr/bin/env bash
# ==============================================================================
# scripts/jira-farm.sh
#
# Stateless autonomous Jira worker loop for KestrelMQ (`KAN` board).
# Runs isolated `claude -p "/run-jira-worker" --model sonnet --max-turns 30`
# sessions up to N tasks (default: 3), exiting immediately when `Ready for Agent`
# has zero unblocked issues.
# ==============================================================================

set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./scripts/jira-farm.sh [MAX_TASKS]

Arguments:
  MAX_TASKS   Maximum number of Ready-for-Agent Jira tickets to process sequentially (default: 3)

Environment overrides:
  CLAUDE_BIN          Path to Claude Code CLI binary (default: claude)
  CLAUDE_MODEL        Model name passed to --model (default: sonnet)
  CLAUDE_MAX_TURNS    Max agentic turns per ticket (default: 30)
  JIRA_PROJECT_KEY    Jira project key (default: KAN)
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

MAX_TASKS="${1:-3}"
if ! [[ "${MAX_TASKS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "[jira-farm] Error: MAX_TASKS must be a positive integer (got '${MAX_TASKS}')." >&2
  usage >&2
  exit 1
fi

CLAUDE_BIN="${CLAUDE_BIN:-claude}"
CLAUDE_MODEL="${CLAUDE_MODEL:-sonnet}"
CLAUDE_MAX_TURNS="${CLAUDE_MAX_TURNS:-30}"
JIRA_PROJECT_KEY="${JIRA_PROJECT_KEY:-KAN}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CANDIDATE_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
if [[ -d "${CANDIDATE_ROOT}/../kestrelmq" && -f "${CANDIDATE_ROOT}/../specs/ARCHITECTURE.md" ]]; then
  WORKSPACE_ROOT="$(cd "${CANDIDATE_ROOT}/.." && pwd)"
else
  WORKSPACE_ROOT="${CANDIDATE_ROOT}"
fi

cd "${WORKSPACE_ROOT}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/jira-farm.XXXXXX")"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

# Pre-flight check via `twg` CLI when available so empty queues exit with zero LLM cost.
# Returns:
#   0 -> at least one unblocked issue is in "Ready for Agent" (or pre-flight unavailable; defer to worker)
#   1 -> confirmed zero unblocked issues in "Ready for Agent"
has_unblocked_ready_issues() {
  if ! command -v twg >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
    return 0
  fi

  local query_json="${TMP_DIR}/ready-check.json"
  local jql="project = ${JIRA_PROJECT_KEY} AND status = \"Ready for Agent\" ORDER BY priority DESC, created ASC"

  if ! twg --mode agent jira workitem query \
    --jql "${jql}" \
    --fields summary,status,priority,issuelinks \
    -o json \
    --output-file "${query_json}" >/dev/null 2>&1; then
    # If twg auth is unavailable in this shell, let Claude Code check via mcp__atlassian__*.
    return 0
  fi

  local unblocked_count
  unblocked_count="$(
    node -e '
      const fs = require("node:fs");
      const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const issues = raw?.data?.issues ?? raw?.issues ?? [];
      const unblocked = issues.filter((issue) => {
        const links = issue?.issuelinks ?? issue?.fields?.issuelinks ?? [];
        const isBlocked = links.some((link) => {
          const isBlocksType =
            link?.type?.name === "Blocks" ||
            link?.type?.inward === "is blocked by";
          const blocker = link?.inwardIssue;
          if (!isBlocksType || !blocker) return false;
          const statusObj = blocker?.fields?.status ?? blocker?.status ?? {};
          const catKey = statusObj?.statusCategory?.key ?? "";
          const statusName = (statusObj?.name ?? "").toLowerCase();
          return catKey !== "done" && statusName !== "done";
        });
        return !isBlocked;
      });
      process.stdout.write(String(unblocked.length));
    ' "${query_json}" 2>/dev/null || echo "-1"
  )"

  if [[ "${unblocked_count}" == "0" ]]; then
    return 1
  fi
  return 0
}

if ! command -v "${CLAUDE_BIN}" >/dev/null 2>&1; then
  echo "[jira-farm] Error: '${CLAUDE_BIN}' CLI not found in PATH." >&2
  exit 127
fi

echo "[jira-farm] Workspace root: ${WORKSPACE_ROOT}"
echo "[jira-farm] Starting stateless batch worker (max_tasks=${MAX_TASKS}, model=${CLAUDE_MODEL}, max_turns=${CLAUDE_MAX_TURNS})"

COMPLETED=0

for ((i = 1; i <= MAX_TASKS; i++)); do
  if ! has_unblocked_ready_issues; then
    echo "[jira-farm] No unblocked issues in 'Ready for Agent' (${JIRA_PROJECT_KEY}). Exiting cleanly."
    break
  fi

  echo "[jira-farm] === Task ${i}/${MAX_TASKS}: launching stateless worker ==="
  ITER_LOG="${TMP_DIR}/worker-${i}.log"

  "${CLAUDE_BIN}" -p "/run-jira-worker" --model "${CLAUDE_MODEL}" --max-turns "${CLAUDE_MAX_TURNS}" \
    | tee "${ITER_LOG}"

  if grep -Fq "NO_READY_ISSUES" "${ITER_LOG}"; then
    echo "[jira-farm] Worker reported NO_READY_ISSUES in 'Ready for Agent'. Exiting cleanly."
    break
  fi

  COMPLETED=$((COMPLETED + 1))
  echo "[jira-farm] === Completed task ${i}/${MAX_TASKS} ==="
done

echo "[jira-farm] Finished. Tasks processed: ${COMPLETED}/${MAX_TASKS}."
