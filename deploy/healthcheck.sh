#!/usr/bin/env bash

yhagent_health_url() {
    local env_file="$1" address port
    if [[ -n ${YHAGENT_HEALTH_URL:-} ]]; then
        printf '%s\n' "${YHAGENT_HEALTH_URL%/}"
        return
    fi
    address="$(sed -nE 's/^[[:space:]]*SERVER_ADDR[[:space:]]*=[[:space:]]*([^#[:space:]]+).*/\1/p' "$env_file" 2>/dev/null | tail -n 1 || true)"
    address="${address//\"/}"
    address="${address//\'/}"
    port="${address##*:}"
    [[ $port =~ ^[0-9]{1,5}$ ]] || port=8080
    printf 'http://127.0.0.1:%s\n' "$port"
}

yhagent_wait_http() {
    local base="$1" endpoint="${2:-readyz}" attempt
    for ((attempt=0; attempt<20; attempt++)); do
        if curl --fail --silent --noproxy '*' --max-time 2 "${base}/${endpoint}" >/dev/null; then
            return 0
        fi
        sleep 1
    done
    return 1
}
