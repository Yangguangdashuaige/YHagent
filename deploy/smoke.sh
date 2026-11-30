#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$root/deploy/healthcheck.sh"
for script in "$root"/deploy/*.sh; do bash -n "$script"; done
scratch="$(mktemp -d)"
pid=""
cleanup() {
    if [[ -n $pid ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
    if [[ $scratch == */tmp.* && -d $scratch ]]; then rm -rf -- "$scratch"; fi
}
trap cleanup EXIT
(cd "$root/server" && CGO_ENABLED=0 go build -trimpath -o "$scratch/yhagent-server" ./cmd/server)
cd "$scratch"
port="${YHAGENT_SMOKE_PORT:-18359}"
base="http://127.0.0.1:$port"
SERVER_ADDR="127.0.0.1:$port" SERVER_TOKEN="ci-smoke-token" FEEDBACK_DB=0 \
    ./yhagent-server >server.log 2>&1 &
pid=$!
if ! yhagent_wait_http "$base"; then cat server.log >&2; exit 1; fi
kill -0 "$pid"
curl --fail --silent --noproxy '*' "$base/healthz" | grep -q '"status":"ok"'
curl --fail --silent --noproxy '*' "$base/readyz" | grep -q '"turn_replay":true'
curl --fail --silent --noproxy '*' -H 'Authorization: Bearer ci-smoke-token' "$base/v1/desktop/status" | grep -q '"model":"yhagent"'
test "$(curl --silent --noproxy '*' -o /dev/null -w '%{http_code}' "$base/v1/desktop/status")" = 401
curl --fail --silent --noproxy '*' "$base/trace.html" | grep -F 'src="/trace-ui.js"' >/dev/null
curl --fail --silent --noproxy '*' "$base/trace-ui.js" | grep -F '/v1/traces/stats' >/dev/null
test "$(curl --silent --noproxy '*' -H 'Authorization: Bearer ci-smoke-token' -o /dev/null -w '%{http_code}' "$base/v1/traces/stats")" = 403
