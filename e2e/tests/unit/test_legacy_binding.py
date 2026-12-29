"""Regression test for the thin single-CLI legacy invocation binding.

The legacy binding previously rebound ``harness.invoke_claude`` to a wrapper
that re-called ``harness.invoke_claude`` — which was now the wrapper itself,
raising ``TypeError: ... got multiple values for keyword argument 'binary'``.
The wrapper now captures the core function before rebinding. This test fails
if the binding regresses (a real TypeError, not just a mock mismatch).
"""

from __future__ import annotations

import importlib.util
import os
import sys
import unittest
from pathlib import Path

_E2E_DIR = Path(__file__).resolve().parent.parent.parent

os.environ.setdefault("DRY_RUN", "1")
os.environ.setdefault("NO_GITHUB", "1")
os.environ.setdefault("ISSUE_NUMBER", "0")
os.environ.setdefault("NATS_URL", "nats://localhost:4222")


def _load_harness():
    spec = importlib.util.spec_from_file_location("harness", _E2E_DIR / "harness.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["harness"] = mod
    spec.loader.exec_module(mod)
    return mod


harness = _load_harness()


class TestLegacyBinding(unittest.TestCase):
    def test_legacy_binding_does_not_recurse(self):
        saved = harness.invoke_claude
        try:
            spec = importlib.util.spec_from_file_location(
                "legacy_cli_binding_test", _E2E_DIR / "claude-myrmidon.py"
            )
            mod = importlib.util.module_from_spec(spec)
            sys.modules["legacy_cli_binding_test"] = mod
            try:
                spec.loader.exec_module(mod)
            finally:
                sys.modules.pop("legacy_cli_binding_test", None)

            # The rebound global must resolve through the legacy wrapper to the
            # core function — never recurse back into itself.
            result = harness.invoke_claude(
                "prompt", scope="plan", stage="plan", iteration=1, task_id="t1"
            )
            self.assertIsInstance(result, str)
            self.assertTrue(result)
        finally:
            harness.invoke_claude = saved


if __name__ == "__main__":
    unittest.main()
