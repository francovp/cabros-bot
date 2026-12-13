#!/usr/bin/env bash
# Cloudflare Workers smoke checks (issue #1449).
#
# Probes a Workers deployment (local `wrangler dev`, preview, or production)
# and verifies the HTTP-only feature matrix in docs/cloudflare-workers.md:
# health/readiness, the OpenAPI contract, authenticated status, API-key
# rejection on protected writes, validation before delivery, and the
# WORKERS_TARGET_UNAVAILABLE gate on process-owned routes.
#
# The script delivers nothing: the authenticated webhook probe sends an
# unsupported channel name, which validation rejects before any notification.
#
# Usage:
#   WORKERS_BASE_URL=https://cabros-bot-api-preview.<account>.workers.dev \
#   WEBHOOK_API_KEY=... workers/api/smoke.sh
#
# Env:
#   WORKERS_BASE_URL        base URL to probe (required)
#   WEBHOOK_API_KEY         sent as x-api-key via stdin, never argv (required)
#   SMOKE_TIMEOUT_SECONDS   curl --max-time per probe (default: 15)
#
# Exit codes: 0 all checks passed, 2 usage/auth env missing, 3 check failed.
set -u

BASE_URL="${WORKERS_BASE_URL:-}"
TIMEOUT="${SMOKE_TIMEOUT_SECONDS:-15}"

fail() {
	echo "SMOKE_FAILED: $1 (probed ${BASE_URL:-<unset>})." >&2
	exit 3
}

if [[ -z "$BASE_URL" ]]; then
	echo "SMOKE_USAGE: WORKERS_BASE_URL is required." >&2
	exit 2
fi

if [[ -z "${WEBHOOK_API_KEY:-}" ]]; then
	echo "SMOKE_USAGE: WEBHOOK_API_KEY is required; it is sent via stdin and never printed." >&2
	exit 2
fi

# probe <method> <path> <auth: none|valid|invalid> <data>
# Prints the HTTP status code. The API key travels through curl's stdin
# header stream (-H @-), matching ops/production-smoke-probe.sh, so the
# secret never appears in argv, URLs, or logs.
probe() {
	local method="$1" path="$2" auth="$3" data="${4:-}"
	local header_arg=()
	case "$auth" in
		none) ;;
		valid) header_arg=(-H @-) ;;
		invalid) header_arg=(-H "x-api-key: smoke-invalid-key") ;;
		*) echo "SMOKE_USAGE: unknown auth mode $auth" >&2; exit 2 ;;
	esac

	local out
	if [[ "$auth" == "valid" ]]; then
		out="$(printf 'x-api-key: %s\n' "$WEBHOOK_API_KEY" | curl --silent --show-error --max-time "$TIMEOUT" \
			-X "$method" ${header_arg[@]+"${header_arg[@]}"} ${data:+-d "$data"} -H 'Content-Type: application/json' \
			-o /dev/null -w '%{http_code}' "${BASE_URL}${path}" 2>/dev/null)" || true
	else
		out="$(curl --silent --show-error --max-time "$TIMEOUT" \
			-X "$method" ${header_arg[@]+"${header_arg[@]}"} ${data:+-d "$data"} -H 'Content-Type: application/json' \
			-o /dev/null -w '%{http_code}' "${BASE_URL}${path}" 2>/dev/null)" || true
	fi
	echo "${out:-000}"
}

expect() {
	local label="$1" actual="$2" expected="$3"
	if [[ "$actual" != "$expected" ]]; then
		fail "$label returned HTTP $actual, expected $expected"
	fi
	echo "ok: $label -> HTTP $actual"
}

expect_any() {
	local label="$1" actual="$2"; shift 2
	local code
	for code in "$@"; do
		if [[ "$actual" == "$code" ]]; then
			echo "ok: $label -> HTTP $actual"
			return
		fi
	done
	fail "$label returned HTTP $actual, expected one of $*"
}

# Capture /api/status headers to prove the Workers target served the reply.
STATUS_HEADERS="$(printf 'x-api-key: %s\n' "$WEBHOOK_API_KEY" | curl --silent --show-error --max-time "$TIMEOUT" \
	-H @- -D - -o /dev/null "${BASE_URL}/api/status" 2>/dev/null)" || STATUS_HEADERS=""

expect "GET /healthcheck" "$(probe GET /healthcheck none)" "200"
expect_any "GET /ready" "$(probe GET /ready none)" "200" "503"
expect "GET /openapi.json" "$(probe GET /openapi.json none)" "200"
expect_any "GET /api/status (valid key)" "$(probe GET /api/status valid)" "200"

if ! printf '%s' "$STATUS_HEADERS" | grep -qi '^x-cabros-deployment-target: cloudflare-workers'; then
	fail "GET /api/status did not carry x-cabros-deployment-target: cloudflare-workers; the probed deployment is not the Workers target"
fi
echo "ok: x-cabros-deployment-target header present on /api/status"

expect_any "POST /api/webhook/alert (no key)" "$(probe POST /api/webhook/alert none '{}')" "401" "403"
expect_any "POST /api/webhook/alert (invalid key)" "$(probe POST /api/webhook/alert invalid '{}')" "401" "403"
expect "POST /api/webhook/alert (valid key, invalid channel)" "$(probe POST /api/webhook/alert valid '{"text":"smoke","channels":["bogus"]}')" "400"
expect "GET /api/jobs (gated on Workers)" "$(probe GET /api/jobs valid)" "503"

SYMBOL_BODY="$(printf 'x-api-key: %s\n' "$WEBHOOK_API_KEY" | curl --silent --show-error --max-time "$TIMEOUT" -H @- -H 'Content-Type: application/json' -d '{"query":"BTC"}' "${BASE_URL}/api/symbols/resolve")" || fail "symbol resolution request failed"
if ! printf '%s' "$SYMBOL_BODY" | grep -Eq '"totalEntries":[[:space:]]*[1-9][0-9]*'; then
	fail "symbol alias table is empty or unavailable"
fi
echo "ok: symbol alias table is populated"

echo "SMOKE_OK: all Workers checks passed (probed $BASE_URL)."
echo "Record the exact deployed version ID from the wrangler deploy output alongside this result before cutover."
