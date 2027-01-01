#!/usr/bin/env bash
# Hermetic M2 mesh ladder test — spawns one process per role against a temp
# NATS server (never the live bus) and asserts:
#   1. DRY-RUN ladder (plan → test → implement → review → ship) completes
#   2. Chaos case: SIGKILL the test-role worker mid-stage and prove the
#      ladder still completes — restart = re-run holds across processes
#
# Exit 0 iff both cases pass. Requires: nats-server on PATH, python3.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYTHON="${PYTHON:-python3}"
ISSUE_NUMBER="${ISSUE_NUMBER:-1}"
CASE="${1:-all}"

RED='\033[0;31m'; GREEN='\033[0;32m'; NC='\033[0m'
fails=0
pass() { echo -e "  ${GREEN}✓ PASS${NC}: $1"; }
fail() { echo -e "  ${RED}✗ FAIL${NC}: $1"; fails=$((fails + 1)); }

# ── Temp NATS server ────────────────────────────────────────────────────────
for _tool in nats-server python3; do
  if ! command -v "$_tool" >/dev/null 2>&1; then
    echo "SKIP/FAIL: $_tool not found on PATH — cannot run the hermetic M2 ladder test" >&2
    exit 1
  fi
done

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/m2-mesh.XXXXXX")"
mkdir -p "$TMP_DIR/store" "$TMP_DIR/logs"

PORT="$("$PYTHON" - <<'PY'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
)"

NATS_URL="nats://127.0.0.1:$PORT"
STORE_DIR="$TMP_DIR/store"

# shellcheck disable=SC2329  # Invoked indirectly by the trap below.
cleanup() {
  if [[ -n "${NATS_PID:-}" ]] && kill -0 "$NATS_PID" 2>/dev/null; then
    if ! kill "$NATS_PID" 2>/dev/null; then
      echo "warn: kill $NATS_PID failed (pid still alive?)" >&2
    fi
    if wait "$NATS_PID" 2>/dev/null; then
      :
    fi
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo ""
echo "╔══════════════════════════════════════════════════════╗"
echo "║  M2 mesh ladder test (hermetic, DRY_RUN)             ║"
echo "╚══════════════════════════════════════════════════════╝"
echo ""
echo "Starting temp NATS server on $NATS_URL (store: $STORE_DIR)..."

nats-server --addr 127.0.0.1 --port "$PORT" --jetstream --store_dir "$STORE_DIR" \
  > "$TMP_DIR/logs/nats.log" 2>&1 &
NATS_PID=$!

# Wait for the port to accept connections (up to 15s).
for _ in $(seq 1 30); do
  if "$PYTHON" -c "import socket; s=socket.socket(); s.connect(('127.0.0.1', $PORT)); s.close()" 2>/dev/null; then
    break
  fi
  sleep 0.5
done
sleep 1  # let the server finish boot

# ── Case 1: DRY_RUN ladder ──────────────────────────────────────────────────
if [[ "$CASE" == "all" || "$CASE" == "ladder" ]]; then
  echo ""
  echo "Case 1 — DRY_RUN ladder (plan → test → implement → review → ship)"
  set +e
DRY_RUN=1 NO_GITHUB=1 \
  "$PYTHON" "$SCRIPT_DIR/mesh-launcher.py" \
    --nats-url "$NATS_URL" \
    --issue-number "$ISSUE_NUMBER" \
    --task-id "m2-ladder-test" \
    --team-id "ecosystem" \
    --dry-run \
    --completion-timeout 90 > "$TMP_DIR/logs/ladder.log" 2>&1
ladder_rc=$?
set -e
cat "$TMP_DIR/logs/ladder.log"
  if [[ $ladder_rc -eq 0 ]] && grep -q "task.completed" "$TMP_DIR/logs/ladder.log"; then
    pass "ladder completed across one process per role"
  else
    fail "ladder failed (exit $ladder_rc)"
  fi
fi

# ── Case 2: Chaos — kill the test-role worker mid-stage ─────────────────────
if [[ "$CASE" == "all" || "$CASE" == "chaos" ]]; then
  echo ""
  echo "Case 2 — Chaos (SIGKILL test-role worker mid-stage, respawn, recover)"
  set +e
DRY_RUN=1 NO_GITHUB=1 \
  "$PYTHON" "$SCRIPT_DIR/mesh-launcher.py" \
    --nats-url "$NATS_URL" \
    --issue-number "$ISSUE_NUMBER" \
    --task-id "m2-chaos-test" \
    --team-id "ecosystem" \
    --dry-run \
    --chaos \
    --stage-delay-ms 1500 \
    --kill-after-seconds 0.6 \
    --completion-timeout 90 > "$TMP_DIR/logs/chaos.log" 2>&1
chaos_rc=$?
set -e
cat "$TMP_DIR/logs/chaos.log"
  if [[ $chaos_rc -eq 0 ]] \
    && grep -q "returncode=-9" "$TMP_DIR/logs/chaos.log" \
    && grep -q "RESTART = RE-RUN holds" "$TMP_DIR/logs/chaos.log"; then
    pass "test-role worker killed mid-stage, respawned, ladder completed"
  else
    fail "chaos case failed (exit $chaos_rc)"
  fi
fi

# ── Summary ─────────────────────────────────────────────────────────────────
echo ""
if [[ $fails -eq 0 ]]; then
  echo -e "${GREEN}All M2 mesh ladder checks passed.${NC}"
  exit 0
else
  echo -e "${RED}$fails check(s) failed.${NC}"
  exit 1
fi
