#!/usr/bin/env bash
# Topology T2: Multiple shells via tmux
# Each service runs in its own tmux pane with a separate PTY.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ODYSSEUS_ROOT="$(dirname "$(dirname "$SCRIPT_DIR")")"
source "$ODYSSEUS_ROOT/e2e/lib/common.sh"

SESSION_NAME="hi-ipc-test"
NATS_PORT="${NATS_PORT:-14222}"
NATS_MONITOR_PORT="${NATS_MONITOR_PORT:-18222}"
AGAMEMNON_PORT="${AGAMEMNON_PORT:-18080}"

ACTION="${1:-setup}"

case "$ACTION" in
    setup)
        command -v tmux &>/dev/null || { echo "ERROR: tmux not installed" >&2; exit 1; }

        if tmux has-session -t "$SESSION_NAME" 2>/dev/null; then
            echo "Session '$SESSION_NAME' already exists. Run: $0 teardown"
            exit 1
        fi

        info "Creating tmux session: $SESSION_NAME"

        # Pane 0: NATS server
        tmux new-session -d -s "$SESSION_NAME" -n "services" \
            "nats-server -js -p $NATS_PORT -m $NATS_MONITOR_PORT --store_dir /tmp/hi-ipc-nats 2>&1; read"

        wait_for "http://localhost:${NATS_MONITOR_PORT}/healthz" "NATS" 15 || {
            echo "NATS failed to start in tmux. Check: tmux attach -t $SESSION_NAME" >&2
            exit 1
        }
        echo "  NATS running (port $NATS_PORT, monitor $NATS_MONITOR_PORT)"

        # Pane 1: Agamemnon
        agamemnon_bin=""
        for candidate in \
            "${ODYSSEUS_ROOT}/build/Agamemnon/Agamemnon_server" \
            "${ODYSSEUS_ROOT}/control/Agamemnon/build/debug/Agamemnon_server"; do
            [ -x "$candidate" ] && agamemnon_bin="$candidate" && break
        done
        [ -z "$agamemnon_bin" ] && { echo "ERROR: Agamemnon_server not found" >&2; exit 1; }

        # AGAMEMNON_API_KEY is required or the server FATAL-exits (server_main.cpp);
        # use the same default the REST helpers send (e2e/lib/agamemnon.sh).
        tmux split-window -t "$SESSION_NAME" -h \
            "NATS_URL=nats://localhost:$NATS_PORT PORT=$AGAMEMNON_PORT AGAMEMNON_API_KEY=${AGAMEMNON_API_KEY:-e2e-test-key} $agamemnon_bin 2>&1; read"

        wait_for "http://localhost:${AGAMEMNON_PORT}/v1/health" "Agamemnon" 20 || {
            echo "Agamemnon failed. Check: tmux attach -t $SESSION_NAME" >&2
            exit 1
        }
        echo "  Agamemnon running (port $AGAMEMNON_PORT)"

        # Pane 2: Hello myrmidon (C++ worker — Myrmidons/hello-world/main.cpp)
        myrmidon_bin=""
        for candidate in \
            "${ODYSSEUS_ROOT}/build/Myrmidons/hello-world/hello_myrmidon" \
            "${ODYSSEUS_ROOT}/provisioning/Myrmidons/hello-world/build/hello_myrmidon"; do
            [ -x "$candidate" ] && myrmidon_bin="$candidate" && break
        done
        [ -z "$myrmidon_bin" ] && { echo "ERROR: hello_myrmidon not found. Run 'just build' first." >&2; exit 1; }

        tmux split-window -t "$SESSION_NAME" -v \
            "NATS_URL=nats://localhost:$NATS_PORT $myrmidon_bin 2>&1; read"

        sleep 2
        echo "  Hello-myrmidon running"

        echo ""
        echo "Services ready in tmux session '$SESSION_NAME'."
        echo "  Attach:   tmux attach -t $SESSION_NAME"
        echo "  Test:     just e2e-test-tmux-run"
        echo "  Teardown: just e2e-test-tmux-teardown"
        ;;

    teardown)
        # tmux exits 1 when the session does not exist — guard with has-session.
        if tmux has-session -t "$SESSION_NAME" 2>/dev/null; then
            if ! tmux kill-session -t "$SESSION_NAME"; then
                echo "warn: failed to kill tmux session $SESSION_NAME" >&2
            fi
        fi
        # rm of a non-existent path under -rf is silent and exits 0; the only
        # remaining failure mode is permission denied, which we want to surface.
        if [ -e /tmp/hi-ipc-nats ]; then
            if ! rm -rf /tmp/hi-ipc-nats; then
                echo "warn: failed to remove /tmp/hi-ipc-nats" >&2
            fi
        fi
        echo "Tmux session '$SESSION_NAME' terminated."
        ;;

    *)
        echo "Usage: $0 setup|teardown" >&2
        exit 1
        ;;
esac
