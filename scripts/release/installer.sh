#!/usr/bin/env bash
# Entry point for the bundled Odysseus release installer.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec python3 "$ROOT/installer.py" "$@"
