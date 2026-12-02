#!/usr/bin/env bash
# Bootstrap the self-hosted KestrelMQ stack. Safe to re-run: existing .env.selfhost is kept.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

COMPOSE_FILE=docker-compose.selfhost.yml
ENV_FILE=.env.selfhost
EXAMPLE_FILE=.env.selfhost.example
HEALTH_URL=http://localhost:8080/v1/health
DASHBOARD_URL=http://localhost:3000
TIMEOUT_SEC=180

fail() {
  echo "error: $*" >&2
  exit 1
}

for cmd in docker openssl curl; do
  command -v "$cmd" >/dev/null 2>&1 || fail "'$cmd' is required but not installed"
done
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 ('docker compose') is required"
docker info >/dev/null 2>&1 || fail "the Docker daemon is not reachable"

compose() {
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
}

set_secret() {
  local key=$1 value=$2 file=$3
  grep -q "^${key}=" "$file" || fail "${key} is missing from ${EXAMPLE_FILE}"
  # Rewritten with shell builtins so secrets never appear in process arguments.
  local line
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line == "${key}="* ]]; then
      printf '%s=%s\n' "$key" "$value"
    else
      printf '%s\n' "$line"
    fi
  done <"$file" >"${file}.next"
  mv "${file}.next" "$file"
}

if [[ ! -f $ENV_FILE ]]; then
  umask 077
  tmp="${ENV_FILE}.tmp"
  trap 'rm -f "$tmp" "${tmp}.next"' EXIT
  cp "$EXAMPLE_FILE" "$tmp"
  for key in POSTGRES_PASSWORD APP_SECRET JWT_ACCESS_SECRET JWT_REFRESH_SECRET \
    ENCRYPTION_MASTER_KEY CORE_ADMIN_SECRET; do
    value=$(openssl rand -hex 32)
    set_secret "$key" "$value" "$tmp"
  done
  mv "$tmp" "$ENV_FILE"
  trap - EXIT
  echo "Generated ${ENV_FILE} with new secrets. Back it up."
fi

compose up -d --build

echo "Waiting for ${HEALTH_URL} ..."
deadline=$((SECONDS + TIMEOUT_SEC))
until curl -fsS --max-time 5 "$HEALTH_URL" >/dev/null 2>&1; do
  if ((SECONDS >= deadline)); then
    compose ps >&2
    compose logs --tail=50 migrate core-api >&2
    fail "API not healthy after ${TIMEOUT_SEC}s"
  fi
  sleep 2
done

echo "KestrelMQ is ready."
echo "Dashboard: ${DASHBOARD_URL}"
echo "API:       http://localhost:8080"
