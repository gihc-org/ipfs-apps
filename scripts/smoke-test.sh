#!/usr/bin/env bash
# Smoke test for et deployet Krog-miljø.
#
# Dækker gæste-krog-flowet ende-til-ende mod ét origin (frontend + API + WS):
# /healthz, opret krog, hent metadata, WebSocket-join med to gæster,
# signal/media-state-relay, luk krog med ejer-nøgle og (valgfrit) at rækken
# faktisk er væk i databasen.
#
# Brug:
#   ./scripts/smoke-test.sh https://krog.test.gihc.online
#   ./scripts/smoke-test.sh https://krog.test.gihc.online --namespace krog-test
#   ./scripts/smoke-test.sh https://krog.test.gihc.online --insecure   # staging-cert
#   ./scripts/smoke-test.sh https://krog.test.gihc.online \
#       --resolve krog.test.gihc.online:443:65.109.233.92               # DNS endnu ikke slået igennem
#
# --namespace slår databasen op via `kubectl exec` i postgres-poden; uden
# flaget springes DB-verifikationen over (fx fra en maskine uden kubeconfig).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ORIGIN="${1:?Usage: $0 <origin> [--namespace <ns>] [--insecure]}"
shift

NAMESPACE=""
INSECURE=0
RESOLVE_SPEC=""
while [ $# -gt 0 ]; do
    case "$1" in
        --namespace)
            NAMESPACE="${2:?--namespace kræver et navn}"
            shift 2
            ;;
        --insecure)
            INSECURE=1
            shift
            ;;
        --resolve)
            # Samme syntaks som curl: host:port:ip
            RESOLVE_SPEC="${2:?--resolve kræver host:port:ip}"
            shift 2
            ;;
        *)
            echo "Ukendt argument: $1" >&2
            exit 2
            ;;
    esac
done

ORIGIN="${ORIGIN%/}"
CURL=(curl -sS --max-time 10)
if [ "$INSECURE" = 1 ]; then
    CURL+=(-k)
fi
if [ -n "$RESOLVE_SPEC" ]; then
    CURL+=(--resolve "$RESOLVE_SPEC")
fi

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

ok() {
    echo "ok  $1"
}

# check <label> <forventet-status> <faktisk-status>
check() {
    local label="$1" expected="$2" actual="$3"
    [ "$actual" = "$expected" ] || fail "${label} — forventede ${expected}, fik ${actual}"
    ok "$label"
}

# request <metode> <sti> [ekstra curl-args...] → sætter STATUS og BODY
request() {
    local method="$1" path="$2"
    shift 2
    local response
    response=$("${CURL[@]}" -w $'\n%{http_code}' -X "$method" "${ORIGIN}${path}" "$@")
    STATUS="${response##*$'\n'}"
    BODY="${response%$'\n'*}"
}

json_get() {
    python3 -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1], ""))' "$1"
}

KROG_ID=""
OWNER_TOKEN=""

cleanup() {
    if [ -n "$KROG_ID" ] && [ -n "$OWNER_TOKEN" ]; then
        "${CURL[@]}" -o /dev/null -X DELETE \
            -H "X-Owner-Token: ${OWNER_TOKEN}" \
            "${ORIGIN}/v1/kroge/${KROG_ID}" || true
    fi
}
trap cleanup EXIT

# ── 1. Liveness ────────────────────────────────────────────────────────────
request GET /healthz
check "GET /healthz" "200" "$STATUS"
[ "$BODY" = "ok" ] || fail "GET /healthz — body var '${BODY}', forventede 'ok'"

# ── 2. Opret krog ──────────────────────────────────────────────────────────
KROG_NAME="Smoke $RANDOM"
request POST /v1/kroge -H "Content-Type: application/json" -d "{\"name\":\"${KROG_NAME}\"}"
check "POST /v1/kroge" "201" "$STATUS"

KROG_ID=$(printf '%s' "$BODY" | json_get id)
OWNER_TOKEN=$(printf '%s' "$BODY" | json_get owner_token)
[ -n "$KROG_ID" ] || fail "POST /v1/kroge — svar uden id: ${BODY}"
[ -n "$OWNER_TOKEN" ] || fail "POST /v1/kroge — svar uden owner_token: ${BODY}"
printf '%s' "$BODY" | grep -q "/krog.html?id=${KROG_ID}" \
    || fail "POST /v1/kroge — url peger ikke på krogen: ${BODY}"
ok "POST /v1/kroge returnerer id, url og owner_token"

# ── 3. Metadata (link-åbning) ──────────────────────────────────────────────
request GET "/v1/kroge/${KROG_ID}"
check "GET /v1/kroge/:id" "200" "$STATUS"
[ "$(printf '%s' "$BODY" | json_get name)" = "$KROG_NAME" ] \
    || fail "GET /v1/kroge/:id — navn matcher ikke: ${BODY}"
if printf '%s' "$BODY" | grep -q owner_token; then
    fail "GET /v1/kroge/:id lækker owner_token: ${BODY}"
fi
ok "GET /v1/kroge/:id lækker ikke owner_token"

request GET "/v1/kroge/$(python3 -c 'import uuid; print(uuid.uuid4())')"
check "GET /v1/kroge/:ukendt-id (forventer 404)" "404" "$STATUS"

# ── 4. WebSocket: gæste-flow med to deltagere ──────────────────────────────
WS_ORIGIN="${ORIGIN/http:/ws:}"
WS_ORIGIN="${WS_ORIGIN/https:/wss:}"
WS_ARGS=("$WS_ORIGIN" "$KROG_ID")
if [ "$INSECURE" = 1 ]; then
    WS_ARGS+=(--insecure)
fi
if [ -n "$RESOLVE_SPEC" ]; then
    # curl-syntaksen er host:port:ip — websocket-klienten skal have host + ip.
    WS_ARGS+=(--connect-ip "${RESOLVE_SPEC##*:}" --sni "${RESOLVE_SPEC%%:*}")
fi
python3 "${SCRIPT_DIR}/smoke-ws.py" "${WS_ARGS[@]}" \
    || fail "WebSocket-gæsteflow mod ${WS_ORIGIN}/v1/ws/${KROG_ID}"

# ── 5. Luk krog (ejer-nøgle) ───────────────────────────────────────────────
request DELETE "/v1/kroge/${KROG_ID}"
check "DELETE /v1/kroge/:id uden ejer-nøgle (forventer 403)" "403" "$STATUS"

request DELETE "/v1/kroge/${KROG_ID}" -H "X-Owner-Token: $(python3 -c 'import uuid; print(uuid.uuid4())')"
check "DELETE /v1/kroge/:id med forkert nøgle (forventer 403)" "403" "$STATUS"

request DELETE "/v1/kroge/${KROG_ID}" -H "X-Owner-Token: ${OWNER_TOKEN}"
check "DELETE /v1/kroge/:id med ejer-nøgle" "204" "$STATUS"

request GET "/v1/kroge/${KROG_ID}"
check "GET /v1/kroge/:id efter lukning (forventer 404)" "404" "$STATUS"

# Lukket krog må ikke kunne lukkes igen med samme nøgle
request DELETE "/v1/kroge/${KROG_ID}" -H "X-Owner-Token: ${OWNER_TOKEN}"
check "DELETE /v1/kroge/:id igen (forventer 404)" "404" "$STATUS"

CLOSED_KROG_ID="$KROG_ID"
KROG_ID=""
OWNER_TOKEN=""

# ── 6. Databasen (valgfrit, kræver kubectl-adgang) ─────────────────────────
if [ -n "$NAMESPACE" ]; then
    command -v kubectl >/dev/null || fail "--namespace kræver kubectl i PATH"
    COUNT=$(kubectl -n "$NAMESPACE" exec deploy/krog-postgres -- \
        psql -U krog -d krogdb -tAc "SELECT count(*) FROM kroge WHERE id = '${CLOSED_KROG_ID}'" \
        | tr -d '[:space:]')
    [ "$COUNT" = "0" ] || fail "krogen findes stadig i databasen efter lukning (count=${COUNT})"
    ok "krogen er slettet i databasen (kubectl exec → psql)"
fi

echo ""
echo "All Krog smoke tests passed."
