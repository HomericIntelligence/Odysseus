#!/usr/bin/env python3
"""Unit tests for tools/fleet/slurm_preflight.py."""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools" / "fleet"))

import slurm_preflight  # noqa: E402

DIGEST = "sha256:" + "a" * 64
IMAGE = f"ghcr.io/homericintelligence/fleet-worker@{DIGEST}"

VALID_PROBE = """hostname=azure-uk-hpc-login-01.core42.ai
user=micah.villmow
uname_m=x86_64
scheduler=slurm 24.11.5
srun_version=slurm 24.11.5
sbatch_path=/usr/bin/sbatch
srun_path=/usr/bin/srun
enroot_path=/usr/bin/enroot
partition_avail=up
partition_config=PartitionName=main Default=YES State=UP TotalCPUs=128
nodes_total=24
nodes_eligible=18
nodes_min_cpus=128
nodes_max_cpus=128
nodes_min_memory_mb=1048576
nodes_max_memory_mb=1048576
nodes_sample_begin
node001|idle|128|1024G|gpu:4
nodes_sample_end
assoc_begin
llm360||normal
assoc_end
srun_help_begin
--container-image=[USER@][REGISTRY#]IMAGE[:TAG]|PATH_TO_IMAGE
--overlap
srun_help_end
"""


def pool_yaml(
    *,
    admission: bool = True,
    image: str | None = IMAGE,
    host: str = "m1",
    partition: str = "main",
    platform: str = "linux/amd64",
    node_list: list[str] | None = None,
) -> str:
    node_list_yaml = (
        ""
        if node_list is None
        else "    nodeList: []\n"
        if not node_list
        else "    nodeList:\n" + "".join(f"      - {node}\n" for node in node_list)
    )
    return f"""apiVersion: myrmidons/v1
kind: ExecutionPool
metadata:
  name: m1-agents
  displayName: M1 · Codex agents
spec:
  host: {host}
  backend: slurm
  purpose: agents
  platform: {platform}
  workers: 2
  conversationsPerWorker: 24
  allocation: {{cpus: 26, memoryGiB: 58, gpus: 0}}
  overhead: {{cpus: 2, memoryGiB: 10}}
  workload: {{cpus: 24, memoryGiB: 48}}
  workerProfiles:
    - workerId: m1-agents-01
      privateHomeRef: home-ref
      permissionProfileRef: permission-ref
      authProfileRef: auth-ref
    - workerId: m1-agents-02
      privateHomeRef: home-ref-two
      permissionProfileRef: permission-ref
      authProfileRef: auth-ref-two
  runtime:
    program: codex
    version: "0.179.0"
    nestedAgents: false
    authentication: independent-native-login
  container:
    image: {image if image is not None else "null"}
  slurm:
    partition: {partition}
    transport: ssh-attach
    containerPlugin: pyxis
{node_list_yaml}  admission: {{enabled: {str(admission).lower()}}}
  schedule:
    enabled: false
    timezone: America/Los_Angeles
    weekdays: [1, 2, 3, 4, 5]
    submit: "08:00"
    drain: "17:00"
    terminate: "18:00"
"""


class SlurmPreflightTests(unittest.TestCase):
    def fixture_manifests(self, contents: str) -> Path:
        directory = Path(tempfile.mkdtemp(prefix="odysseus-slurm-preflight-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(directory, ignore_errors=True))
        (directory / "pools").mkdir()
        (directory / "pools" / "m1-agents.yaml").write_text(contents, encoding="utf-8")
        return directory

    def test_load_pool_projects_only_safe_manifest_fields(self) -> None:
        manifests = self.fixture_manifests(pool_yaml())
        pool = slurm_preflight.load_pool(manifests, "m1-agents")
        self.assertEqual(pool["host"], "m1")
        self.assertEqual(pool["partition"], "main")
        self.assertEqual(pool["nodeList"], [])
        self.assertEqual(pool["allocation"], {"cpus": 26, "memoryGiB": 58, "gpus": 0})
        self.assertEqual(pool["overhead"], {"cpus": 2, "memoryGiB": 10})
        self.assertEqual(pool["workload"], {"cpus": 24, "memoryGiB": 48})
        self.assertTrue(pool["admissionEnabled"])
        self.assertEqual(pool["image"], IMAGE)
        serialized = json.dumps(pool)
        self.assertNotIn("privateHomeRef", serialized)
        self.assertNotIn("auth-ref", serialized)

    def test_manifest_rejects_non_slurm_gpu_or_wrong_image_reference(self) -> None:
        manifests = self.fixture_manifests(pool_yaml(platform="darwin/arm64"))
        with self.assertRaises(ValueError):
            slurm_preflight.load_pool(manifests, "missing-pool")
        bad = self.fixture_manifests(pool_yaml(image="ghcr.io/example/worker:latest"))
        with self.assertRaises(ValueError):
            slurm_preflight.load_pool(bad, "m1-agents")
        gpu = self.fixture_manifests(pool_yaml().replace("gpus: 0", "gpus: 1"))
        with self.assertRaises(ValueError):
            slurm_preflight.load_pool(gpu, "m1-agents")

    def test_node_list_restricts_preflight_and_rejects_invalid_entries(self) -> None:
        node_list = ["fs-mbz-cpu-001", "fs-mbz-cpu-003"]
        manifests = self.fixture_manifests(pool_yaml(node_list=node_list))
        pool = slurm_preflight.load_pool(manifests, "m1-agents")
        self.assertEqual(pool["nodeList"], node_list)
        probe = slurm_preflight.parse_probe_output(
            VALID_PROBE.replace("nodes_total=24", "nodes_total=2")
            .replace("nodes_eligible=18", "nodes_eligible=2")
            + "nodes_configured_missing=0\n"
        )
        report = slurm_preflight.evaluate(pool, probe, site="m1", ssh_host="m1-1")
        self.assertTrue(report["preflightReady"])
        checks = {item["id"]: item["status"] for item in report["checks"]}
        self.assertEqual(checks["node_list_available"], "pass")
        self.assertEqual(report["placement"]["workerNodeShares"], [["fs-mbz-cpu-001"], ["fs-mbz-cpu-003"]])
        missing = slurm_preflight.parse_probe_output(
            VALID_PROBE.replace("nodes_total=24", "nodes_total=2")
            .replace("nodes_eligible=18", "nodes_eligible=2")
            + "nodes_configured_missing=1\n"
        )
        report = slurm_preflight.evaluate(pool, missing, site="m1", ssh_host="m1-1")
        self.assertFalse(report["preflightReady"])
        self.assertIn("node_list_available", {item["id"] for item in report["blockers"]})
        for invalid in ([], ["bad node"], ["node1", "node1"], ["node1"] * 65):
            bad = self.fixture_manifests(pool_yaml(node_list=invalid))
            with self.assertRaises(ValueError):
                slurm_preflight.load_pool(bad, "m1-agents")

    def test_slurm_agent_budget_requires_one_cpu_and_two_gib_per_conversation(self) -> None:
        for field, value in (("cpus", 23), ("memoryGiB", 47)):
            with self.subTest(field=field):
                contents = pool_yaml().replace(
                    {"cpus": "workload: {cpus: 24,", "memoryGiB": "memoryGiB: 48}"}[field],
                    {"cpus": "workload: {cpus: 23,", "memoryGiB": "memoryGiB: 47}"}[field],
                )
                manifests = self.fixture_manifests(contents)
                pool = slurm_preflight.load_pool(manifests, "m1-agents")
                report = slurm_preflight.evaluate(
                    pool,
                    slurm_preflight.parse_probe_output(VALID_PROBE),
                    site="m1",
                    ssh_host="m1-1",
                )
                self.assertFalse(report["preflightReady"])
                self.assertIn("manifest_agent_budget", {item["id"] for item in report["blockers"]})

    def test_node_packing_reports_single_node_cluster_capacity_for_m1_and_m2(self) -> None:
        manifests = self.fixture_manifests(pool_yaml())
        pool = slurm_preflight.load_pool(manifests, "m1-agents")
        for site, cpus, memory_mb, expected_agents in (
            ("m1", 96, 1860000, 96),
            ("m2", 128, 1612647, 128),
        ):
            with self.subTest(site=site):
                probe = slurm_preflight.parse_probe_output(
                    VALID_PROBE.replace("nodes_min_cpus=128", f"nodes_min_cpus={cpus}")
                    .replace("nodes_max_cpus=128", f"nodes_max_cpus={cpus}")
                    .replace("nodes_min_memory_mb=1048576", f"nodes_min_memory_mb={memory_mb}")
                    .replace("nodes_max_memory_mb=1048576", f"nodes_max_memory_mb={memory_mb}")
                )
                report = slurm_preflight.evaluate(pool, probe, site=site, ssh_host=f"{site}-1")
                placement = report["placement"]
                self.assertEqual(placement["maxAgentsPerNode"], expected_agents)
                self.assertEqual(placement["nodesForClusterTarget"], 1)
                checks = {item["id"]: item["status"] for item in report["checks"]}
                self.assertEqual(checks["node_packing_capacity"], "pass")

    def test_split_nodes_evenly_partitions_remainder_to_earlier_workers(self) -> None:
        self.assertEqual(
            slurm_preflight.split_nodes_evenly(["a", "b", "c", "d", "e"], 2),
            [["a", "b", "c"], ["d", "e"]],
        )
        self.assertEqual(slurm_preflight.split_nodes_evenly(["a", "b"], 2), [["a"], ["b"]])

    def test_healthy_login_probe_passes_login_prerequisites_but_marks_attachment_unverified(self) -> None:
        manifests = self.fixture_manifests(pool_yaml())
        pool = slurm_preflight.load_pool(manifests, "m1-agents")
        probe = slurm_preflight.parse_probe_output(VALID_PROBE)
        report = slurm_preflight.evaluate(pool, probe, site="m1", ssh_host="m1-1")
        self.assertTrue(report["preflightReady"])
        self.assertEqual(report["blockers"], [])
        self.assertEqual(
            [item["id"] for item in report["unverified"]],
            ["compute_node_attachment"],
        )
        checks = {item["id"]: item["status"] for item in report["checks"]}
        self.assertEqual(checks["pyxis_plugin"], "pass")
        self.assertEqual(checks["account_association"], "pass")
        self.assertEqual(checks["node_allocation_fit"], "pass")
        self.assertEqual(checks["compute_node_attachment"], "unverified")

    def test_disabled_admission_and_null_image_are_preflight_blockers(self) -> None:
        manifests = self.fixture_manifests(pool_yaml(admission=False, image=None))
        pool = slurm_preflight.load_pool(manifests, "m1-agents")
        report = slurm_preflight.evaluate(
            pool,
            slurm_preflight.parse_probe_output(VALID_PROBE),
            site="m1",
            ssh_host="m1-1",
        )
        self.assertFalse(report["preflightReady"])
        self.assertEqual(
            {item["id"] for item in report["blockers"]},
            {"manifest_admission", "manifest_image"},
        )

    def test_missing_pyxis_bad_platform_no_fit_and_unassociated_partition_fail(self) -> None:
        manifests = self.fixture_manifests(pool_yaml())
        pool = slurm_preflight.load_pool(manifests, "m1-agents")
        probe = slurm_preflight.parse_probe_output(
            VALID_PROBE.replace("uname_m=x86_64", "uname_m=aarch64")
            .replace("nodes_total=24", "nodes_total=24")
            .replace("nodes_eligible=18", "nodes_eligible=0")
            .replace("llm360||normal", "llm360|cpuonly|normal")
            .replace("--container-image=[USER@][REGISTRY#]IMAGE[:TAG]|PATH_TO_IMAGE\n", "")
        )
        report = slurm_preflight.evaluate(pool, probe, site="m1", ssh_host="m1-1")
        self.assertFalse(report["preflightReady"])
        failed = {item["id"] for item in report["blockers"]}
        self.assertIn("login_platform", failed)
        self.assertIn("node_allocation_fit", failed)
        self.assertIn("account_association", failed)
        self.assertIn("pyxis_plugin", failed)

    def test_unreachable_ssh_marks_every_remote_check_failed(self) -> None:
        manifests = self.fixture_manifests(pool_yaml())
        pool = slurm_preflight.load_pool(manifests, "m1-agents")
        probe = slurm_preflight.Probe(
            reachable=False,
            fields={},
            nodes_sample=[],
            associations=[],
            srun_help=[],
            error="Connection timed out",
        )
        report = slurm_preflight.evaluate(pool, probe, site="m1", ssh_host="m1-1")
        self.assertFalse(report["preflightReady"])
        checks = {item["id"]: item["status"] for item in report["checks"]}
        self.assertEqual(checks["ssh_reachable"], "fail")
        self.assertEqual(checks["partition_available"], "fail")
        self.assertEqual(checks["node_allocation_fit"], "fail")

    def test_cli_evaluates_saved_probe_and_site_mismatch_is_rejected(self) -> None:
        manifests = self.fixture_manifests(pool_yaml(admission=False, image=None))
        with tempfile.TemporaryDirectory() as directory:
            probe_file = Path(directory) / "probe.txt"
            probe_file.write_text(VALID_PROBE, encoding="utf-8")
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                status = slurm_preflight.main(
                    [
                        "--site",
                        "m1",
                        "--manifests",
                        str(manifests),
                        "--probe-output",
                        str(probe_file),
                        "--json",
                    ]
                )
            self.assertEqual(status, 1)
            report = json.loads(output.getvalue())
            self.assertEqual(report["schema"], slurm_preflight.SCHEMA)
            self.assertFalse(report["preflightReady"])
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(
                    slurm_preflight.main(
                        [
                            "--site",
                            "m2",
                            "--manifests",
                            str(manifests),
                            "--probe-output",
                            str(probe_file),
                        ]
                    ),
                    2,
                )


if __name__ == "__main__":
    unittest.main()
