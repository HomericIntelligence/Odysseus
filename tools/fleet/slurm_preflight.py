#!/usr/bin/env python3
"""Read-only Slurm/Pyxis readiness preflight for one Myrmidons ExecutionPool.

The probe uses an existing BatchMode SSH/Teleport attachment to inspect one
M1/M2 login host. It never submits a Slurm allocation, writes controller
records, starts a worker, or prints credentials. A passing preflight is a
login-node prerequisite check only; compute-node attachment, container
isolation, and provider execution remain separate qualification gates.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

try:
    import yaml
except ImportError:  # pragma: no cover - PyYAML ships via the pixi env
    sys.exit("slurm_preflight.py requires PyYAML (available via `pixi run`)")

SCHEMA = "hi/odysseus/slurm-preflight/v1"
IDENTIFIER = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
NODE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
DIGEST_IMAGE = re.compile(r"^[^\s@]+@sha256:[0-9a-f]{64}$")
DEFAULT_MANIFESTS = Path(__file__).resolve().parents[2] / "provisioning" / "Myrmidons"
DEFAULT_SSH_HOSTS = {"m1": "m1-1", "m2": "m2-1"}
PLATFORM_BY_MACHINE = {
    "x86_64": "linux/amd64",
    "amd64": "linux/amd64",
    "aarch64": "linux/arm64",
    "arm64": "linux/arm64",
}

PROBE_SCRIPT = r"""set -u
partition="$1"
need_cpus="$2"
need_memory_mb="$3"
node_list="${4:-}"
printf 'hostname=%s\n' "$(hostname -f 2>/dev/null || hostname 2>/dev/null || echo unknown)"
printf 'user=%s\n' "$(id -un 2>/dev/null || echo unknown)"
printf 'uname_m=%s\n' "$(uname -m 2>/dev/null || echo unknown)"
printf 'scheduler=%s\n' "$(sinfo --version 2>/dev/null | head -n 1 || echo unavailable)"
printf 'srun_version=%s\n' "$(srun --version 2>&1 | head -n 1 || echo unavailable)"
printf 'sbatch_path=%s\n' "$(command -v sbatch 2>/dev/null || echo missing)"
printf 'srun_path=%s\n' "$(command -v srun 2>/dev/null || echo missing)"
printf 'enroot_path=%s\n' "$(command -v enroot 2>/dev/null || echo missing)"
printf 'partition_avail=%s\n' "$(sinfo -h -p "$partition" -o '%a' 2>/dev/null | head -n 1 || true)"
printf 'partition_config=%s\n' "$(scontrol show partition "$partition" 2>/dev/null | tr '\n' ' ' | cut -c1-2000 || true)"
printf 'nodes_total=%s\n' "$(sinfo -h -N -p "$partition" -o '%N|%t|%c|%m|%G' 2>/dev/null | awk -F'|' -v wanted="$node_list" 'BEGIN { n=split(wanted, w, ","); if (wanted=="") n=0; for (i=1;i<=n;i++) if (w[i]!="") want[w[i]]=1 } { if (n==0 || ($1 in want)) total++ } END { print total+0 }')"
printf 'nodes_eligible=%s\n' "$(sinfo -h -N -p "$partition" -o '%N|%t|%c|%m|%G' 2>/dev/null | awk -F'|' -v c="$need_cpus" -v m="$need_memory_mb" -v wanted="$node_list" 'BEGIN { n=split(wanted, w, ","); if (wanted=="") n=0; for (i=1;i<=n;i++) if (w[i]!="") want[w[i]]=1 } { if (n==0 || ($1 in want)) { if ($2 !~ /^(down|drain|drng|draining|fail|fail\\*|maint|maint\\*|resv|pow_down|reboot)$/ && $3+0 >= c+0 && $4+0 >= m+0) eligible++ } } END { print eligible+0 }')"
printf 'nodes_configured_missing=%s\n' "$(sinfo -h -N -p "$partition" -o '%N' 2>/dev/null | awk -v wanted="$node_list" 'BEGIN { n=split(wanted, w, ","); if (wanted=="") n=0; for (i=1;i<=n;i++) if (w[i]!="") want[w[i]]=1 } { if ($1 in want) seen[$1]=1 } END { missing=0; for (name in want) if (!(name in seen)) missing++; print missing+0 }')"
sinfo -h -N -p "$partition" -o '%N|%t|%c|%m|%G' 2>/dev/null | awk -F'|' -v wanted="$node_list" 'BEGIN { n=split(wanted, w, ","); if (wanted=="") n=0; for (i=1;i<=n;i++) if (w[i]!="") want[w[i]]=1 } { if (n==0 || ($1 in want)) { if ($2 !~ /^(down|drain|drng|draining|fail|fail\\*|maint|maint\\*|resv|pow_down|reboot)$/) { c=$3+0; m=$4+0; if (c>0) { if (minc==0 || c<minc) minc=c; if (c>maxc) maxc=c } if (m>0) { if (minm==0 || m<minm) minm=m; if (m>maxm) maxm=m } } } } END { printf "nodes_min_cpus=%d\nnodes_max_cpus=%d\nnodes_min_memory_mb=%d\nnodes_max_memory_mb=%d\n", minc, maxc, minm, maxm }'
printf 'nodes_sample_begin\n'
sinfo -h -N -p "$partition" -o '%N|%t|%c|%m|%G' 2>/dev/null | awk -F'|' -v wanted="$node_list" 'BEGIN { n=split(wanted, w, ","); if (wanted=="") n=0; for (i=1;i<=n;i++) if (w[i]!="") want[w[i]]=1 } { if (n==0 || ($1 in want)) print }' | head -n 5 || true
printf 'nodes_sample_end\n'
printf 'assoc_begin\n'
sacctmgr -nP show assoc where user="$(id -un)" format=Account,Partition,QOS 2>/dev/null | head -n 50 || true
printf 'assoc_end\n'
printf 'srun_help_begin\n'
srun --help 2>&1 | grep -E -- '--container-image|--container-mounts|--container-workdir|--overlap' | head -n 20 || true
printf 'srun_help_end\n'
"""


@dataclass(frozen=True)
class Probe:
    reachable: bool
    fields: dict[str, str]
    nodes_sample: list[str]
    associations: list[str]
    srun_help: list[str]
    error: str | None = None


def bounded(value: object, limit: int = 240) -> str:
    text = str(value).replace("\x00", "").replace("\n", " ").replace("\r", " ")
    return text[:limit]


def load_pool(manifests: Path, pool_name: str) -> dict[str, Any]:
    pools_dir = manifests / "pools"
    if not pools_dir.is_dir():
        raise ValueError(f"pools directory not found: {pools_dir}")
    for path in sorted(pools_dir.glob("*.yaml")) + sorted(pools_dir.glob("*.yml")):
        try:
            document = yaml.safe_load(path.read_text(encoding="utf-8"))
        except yaml.YAMLError as error:
            raise ValueError(f"invalid YAML in pool manifest {path.name}: {error}") from error
        if not isinstance(document, dict):
            raise ValueError(f"pool manifest {path.name} must be an object")
        if document.get("kind") != "ExecutionPool":
            raise ValueError(f"unsupported manifest kind in {path.name}")
        metadata = document.get("metadata")
        if not isinstance(metadata, dict) or metadata.get("name") != pool_name:
            continue
        spec = document.get("spec")
        if not isinstance(spec, dict):
            raise ValueError(f"{pool_name}: missing spec")
        if document.get("apiVersion") != "myrmidons/v1":
            raise ValueError(f"{pool_name}: unsupported apiVersion")
        if spec.get("backend") != "slurm":
            raise ValueError(f"{pool_name}: backend must be slurm")
        if spec.get("purpose") not in ("agents", "builds"):
            raise ValueError(f"{pool_name}: unsupported purpose")
        slurm = spec.get("slurm")
        allocation = spec.get("allocation")
        if not isinstance(slurm, dict) or not isinstance(allocation, dict):
            raise ValueError(f"{pool_name}: missing slurm or allocation configuration")
        partition = slurm.get("partition")
        if not isinstance(partition, str) or not IDENTIFIER.match(partition):
            raise ValueError(f"{pool_name}: invalid Slurm partition")
        if slurm.get("transport") != "ssh-attach":
            raise ValueError(f"{pool_name}: transport must be ssh-attach")
        if slurm.get("containerPlugin") != "pyxis":
            raise ValueError(f"{pool_name}: containerPlugin must be pyxis")
        node_list_raw = slurm.get("nodeList")
        node_list: list[str] = []
        if node_list_raw is not None:
            if not isinstance(node_list_raw, list) or not 1 <= len(node_list_raw) <= 64:
                raise ValueError(f"{pool_name}: invalid Slurm nodeList")
            for item in node_list_raw:
                if not isinstance(item, str) or not NODE.match(item) or item in node_list:
                    raise ValueError(f"{pool_name}: invalid Slurm nodeList")
                node_list.append(item)
        for key, minimum in (("cpus", 1), ("memoryGiB", 1), ("gpus", 0)):
            value = allocation.get(key)
            if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
                raise ValueError(f"{pool_name}: invalid allocation.{key}")
        if allocation["gpus"] != 0:
            raise ValueError(f"{pool_name}: Fleet Slurm pools require zero GPUs")
        overhead = spec.get("overhead")
        workload = spec.get("workload")
        if not isinstance(overhead, dict) or not isinstance(workload, dict):
            raise ValueError(f"{pool_name}: missing overhead or workload configuration")
        for section, label in ((overhead, "overhead"), (workload, "workload")):
            for key in ("cpus", "memoryGiB"):
                value = section.get(key)
                if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                    raise ValueError(f"{pool_name}: invalid {label}.{key}")
        for key in ("cpus", "memoryGiB"):
            if overhead[key] + workload[key] > allocation[key]:
                raise ValueError(f"{pool_name}: {key} overhead + workload exceeds allocation")
        container = spec.get("container")
        image = container.get("image") if isinstance(container, dict) else None
        if image is not None and (
            not isinstance(image, str) or not DIGEST_IMAGE.match(image)
        ):
            raise ValueError(f"{pool_name}: container.image must be null or @sha256 digest")
        admission = spec.get("admission")
        if not isinstance(admission, dict) or not isinstance(admission.get("enabled"), bool):
            raise ValueError(f"{pool_name}: invalid admission configuration")
        runtime = spec.get("runtime")
        host = spec.get("host")
        if not isinstance(host, str) or not IDENTIFIER.match(host):
            raise ValueError(f"{pool_name}: invalid host")
        workers = spec.get("workers")
        conversations = spec.get("conversationsPerWorker")
        if not isinstance(workers, int) or workers < 1:
            raise ValueError(f"{pool_name}: invalid workers")
        if not isinstance(conversations, int) or conversations < 0:
            raise ValueError(f"{pool_name}: invalid conversationsPerWorker")
        return {
            "name": pool_name,
            "displayName": metadata.get("displayName"),
            "host": host,
            "purpose": spec["purpose"],
            "platform": spec.get("platform"),
            "workers": workers,
            "conversationsPerWorker": conversations,
            "allocation": {
                "cpus": allocation["cpus"],
                "memoryGiB": allocation["memoryGiB"],
                "gpus": allocation["gpus"],
            },
            "overhead": {"cpus": overhead["cpus"], "memoryGiB": overhead["memoryGiB"]},
            "workload": {"cpus": workload["cpus"], "memoryGiB": workload["memoryGiB"]},
            "partition": partition,
            "nodeList": node_list,
            "admissionEnabled": admission["enabled"],
            "image": image,
            "runtime": (
                {
                    "program": runtime.get("program"),
                    "version": runtime.get("version"),
                }
                if isinstance(runtime, dict)
                else None
            ),
        }
    raise ValueError(f"ExecutionPool not found: {pool_name}")


def ssh_probe(
    host: str,
    partition: str,
    cpus: int,
    memory_mb: int,
    timeout: int,
    *,
    node_list: list[str] | None = None,
) -> Probe:
    command = [
        "ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        f"ConnectTimeout={timeout}",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ServerAliveInterval=5",
        "-o",
        "ServerAliveCountMax=1",
        host,
        "bash",
        "-s",
        "--",
        partition,
        str(cpus),
        str(memory_mb),
        ",".join(node_list or []),
    ]
    try:
        result = subprocess.run(
            command,
            input=PROBE_SCRIPT,
            text=True,
            capture_output=True,
            timeout=max(timeout + 15, 20),
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        return Probe(
            reachable=False,
            fields={},
            nodes_sample=[],
            associations=[],
            srun_help=[],
            error=bounded(type(error).__name__),
        )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip().splitlines()
        return Probe(
            reachable=False,
            fields={},
            nodes_sample=[],
            associations=[],
            srun_help=[],
            error=bounded(detail[-1] if detail else f"ssh exit {result.returncode}"),
        )
    return parse_probe_output(result.stdout)


def parse_probe_output(output: str) -> Probe:
    fields: dict[str, str] = {}
    sections: dict[str, list[str]] = {
        "nodes_sample": [],
        "assoc": [],
        "srun_help": [],
    }
    section: str | None = None
    for raw_line in output.splitlines():
        line = raw_line.strip()
        if line in ("nodes_sample_begin", "assoc_begin", "srun_help_begin"):
            section = line.removesuffix("_begin")
            continue
        if line in ("nodes_sample_end", "assoc_end", "srun_help_end"):
            section = None
            continue
        if section is not None:
            if line:
                sections[section].append(bounded(line))
            continue
        if line and "=" in line:
            key, value = line.split("=", 1)
            if key in {
                "hostname",
                "user",
                "uname_m",
                "scheduler",
                "srun_version",
                "sbatch_path",
                "srun_path",
                "enroot_path",
                "partition_avail",
                "partition_config",
                "nodes_total",
                "nodes_eligible",
                "nodes_configured_missing",
                "nodes_min_cpus",
                "nodes_max_cpus",
                "nodes_min_memory_mb",
                "nodes_max_memory_mb",
            }:
                fields[key] = bounded(value)
    return Probe(
        reachable=True,
        fields=fields,
        nodes_sample=sections["nodes_sample"],
        associations=sections["assoc"],
        srun_help=sections["srun_help"],
    )


def association_matches(lines: list[str], partition: str) -> bool:
    for line in lines:
        fields = line.split("|")
        if len(fields) < 2:
            continue
        declared = fields[1].strip()
        if not declared:
            return True
        partitions = [item.strip() for item in declared.split(",") if item.strip()]
        if partition in partitions:
            return True
    return False


def split_nodes_evenly(nodes: list[str], workers: int) -> list[list[str]]:
    """Partition configured nodes into contiguous shares; extra nodes go to earlier workers."""
    if workers < 1:
        raise ValueError("workers must be positive")
    base, extra = divmod(len(nodes), workers)
    shares: list[list[str]] = []
    start = 0
    for index in range(workers):
        size = base + (1 if index < extra else 0)
        shares.append(nodes[start : start + size])
        start += size
    return shares


def node_packing(pool: dict[str, Any], fields: dict[str, str]) -> dict[str, Any] | None:
    """Compute per-node agent capacity and worker packing from probed node minimums."""
    if pool["purpose"] != "agents":
        return None
    try:
        min_cpus = int(fields.get("nodes_min_cpus", "0"))
        min_memory_mb = int(fields.get("nodes_min_memory_mb", "0"))
    except ValueError:
        min_cpus = min_memory_mb = 0
    conversations = pool["conversationsPerWorker"]
    workload = pool["workload"]
    allocation = pool["allocation"]
    max_agents = 0
    if min_cpus > 0 and min_memory_mb > 0 and workload["cpus"] > 0 and workload["memoryGiB"] > 0:
        max_agents = min(
            (min_cpus * conversations) // workload["cpus"],
            (min_memory_mb * conversations) // (workload["memoryGiB"] * 1024),
        )
    workers_per_node = 0
    if min_cpus > 0 and min_memory_mb > 0:
        workers_per_node = min(
            min_cpus // allocation["cpus"],
            min_memory_mb // (allocation["memoryGiB"] * 1024),
        )
    workers = pool["workers"]
    nodes_for_workers = ((workers + workers_per_node - 1) // workers_per_node) if workers_per_node > 0 else None
    return {
        "nodeMinCpus": min_cpus,
        "nodeMinMemoryMiB": min_memory_mb,
        "maxAgentsPerNode": max_agents,
        "workersPerNode": workers_per_node,
        "nodesForClusterTarget": nodes_for_workers,
    }


def evaluate(
    pool: dict[str, Any],
    probe: Probe,
    *,
    site: str,
    ssh_host: str,
) -> dict[str, Any]:
    checks: list[dict[str, str]] = []

    def add(check_id: str, status: str, detail: str) -> None:
        checks.append({"id": check_id, "status": status, "detail": bounded(detail, 320)})

    add(
        "manifest_admission",
        "pass" if pool["admissionEnabled"] else "fail",
        "admission enabled"
        if pool["admissionEnabled"]
        else "manifest admission.enabled is false; admitting workers would bypass policy",
    )
    add(
        "manifest_image",
        "pass" if pool["image"] else "fail",
        "container image digest is pinned"
        if pool["image"]
        else "container.image is null; no build-observed image digest is available",
    )
    add(
        "manifest_transport",
        "pass",
        "backend=slurm transport=ssh-attach containerPlugin=pyxis",
    )
    add(
        "manifest_platform",
        "pass" if pool.get("platform") in PLATFORM_BY_MACHINE.values() else "fail",
        f"configured {pool.get('platform') or 'unknown'}",
    )
    if pool["purpose"] == "agents":
        conversations = pool["conversationsPerWorker"]
        workload = pool["workload"]
        budget_ok = workload["cpus"] >= conversations and workload["memoryGiB"] >= 2 * conversations
        add(
            "manifest_agent_budget",
            "pass" if budget_ok else "fail",
            f"workload={workload['cpus']} CPU / {workload['memoryGiB']} GiB for "
            f"{conversations} conversation(s); require at least 1 CPU and 2 GiB per conversation",
        )
    else:
        add("manifest_agent_budget", "pass", "build pool has no agent conversations")

    if not probe.reachable:
        add(
            "ssh_reachable",
            "fail",
            f"ssh attachment to {ssh_host} failed: {probe.error or 'unknown'}",
        )
        for check_id in (
            "login_platform",
            "scheduler_tools",
            "partition_available",
            "node_allocation_fit",
            "node_packing_capacity",
            *(["node_list_available"] if pool.get("nodeList") else []),
            "account_association",
            "pyxis_plugin",
            "enroot_present",
        ):
            add(check_id, "fail", "not evaluated because SSH attachment failed")
    else:
        fields = probe.fields
        add("ssh_reachable", "pass", f"reached {fields.get('hostname', ssh_host)} as {fields.get('user', 'unknown')}")
        expected_platform = PLATFORM_BY_MACHINE.get(fields.get("uname_m", "").lower())
        add(
            "login_platform",
            "pass"
            if expected_platform
            and (pool.get("platform") in (None, expected_platform))
            else "fail",
            f"login machine={fields.get('uname_m', 'unknown')} platform={expected_platform or 'unknown'} configured={pool.get('platform') or 'unspecified'}",
        )
        tools_ok = fields.get("sbatch_path") not in (None, "", "missing") and fields.get(
            "srun_path"
        ) not in (None, "", "missing")
        add(
            "scheduler_tools",
            "pass" if tools_ok else "fail",
            f"sbatch={fields.get('sbatch_path', 'unknown')} srun={fields.get('srun_path', 'unknown')} scheduler={fields.get('scheduler', 'unknown')}",
        )
        avail = fields.get("partition_avail", "").lower()
        add(
            "partition_available",
            "pass" if avail in ("up", "mix", "idle") else "fail",
            f"partition={pool['partition']} avail={avail or 'unknown'} config={fields.get('partition_config', 'unavailable')}",
        )
        try:
            total = int(fields.get("nodes_total", "0"))
            eligible = int(fields.get("nodes_eligible", "0"))
        except ValueError:
            total = eligible = 0
        add(
            "node_allocation_fit",
            "pass" if eligible > 0 else "fail",
            f"nodes_total={total} nodes_eligible={eligible} required_cpus={pool['allocation']['cpus']} required_memory_mib={pool['allocation']['memoryGiB'] * 1024} sample={probe.nodes_sample[:2]}",
        )
        packing = node_packing(pool, fields)
        if packing is None:
            add("node_packing_capacity", "pass", "build pool has no agent conversations")
        else:
            conversations = pool["conversationsPerWorker"]
            jobs_ok = (
                packing["maxAgentsPerNode"] >= conversations
                and packing["workersPerNode"] >= 1
                and packing["nodesForClusterTarget"] is not None
            )
            add(
                "node_packing_capacity",
                "pass" if jobs_ok else "fail",
                f"node_min_cpus={packing['nodeMinCpus']} node_min_memory_mib={packing['nodeMinMemoryMiB']} "
                f"max_agents_per_node={packing['maxAgentsPerNode']} worker_conversations={conversations} "
                f"workers_per_node={packing['workersPerNode']} cluster_conversations={pool['workers'] * conversations} "
                f"nodes_for_cluster_target={packing['nodesForClusterTarget'] if packing['nodesForClusterTarget'] is not None else 'unknown'}",
            )
        if pool.get("nodeList"):
            try:
                missing = int(fields.get("nodes_configured_missing", "0"))
            except ValueError:
                missing = -1
            add(
                "node_list_available",
                "pass" if missing == 0 else "fail",
                f"configured_nodes={len(pool['nodeList'])} missing={missing}",
            )
        add(
            "account_association",
            "pass" if association_matches(probe.associations, pool["partition"]) else "fail",
            f"associations={probe.associations[:4]}",
        )
        has_pyxis = any("--container-image" in line for line in probe.srun_help)
        add(
            "pyxis_plugin",
            "pass" if has_pyxis else "fail",
            "srun exposes container-image plugin flags"
            if has_pyxis
            else f"srun help did not expose --container-image: {probe.srun_help[:3]}",
        )
        enroot = fields.get("enroot_path", "")
        add(
            "enroot_present",
            "pass" if enroot and enroot != "missing" else "fail",
            f"enroot={enroot or 'unknown'}",
        )
    add(
        "compute_node_attachment",
        "unverified",
        "login-node probe does not establish allocation-local gateway reachability, "
        "container isolation, provider authentication, or a live worker turn",
    )
    add(
        "requested_worker_capacity",
        "pass",
        f"manifest requests {pool['workers']} worker(s) x {pool['conversationsPerWorker']} conversation(s); "
        f"{pool['allocation']['cpus']} CPU / {pool['allocation']['memoryGiB']} GiB per worker; "
        f"workload={pool['workload']['cpus']} CPU / {pool['workload']['memoryGiB']} GiB",
    )
    blockers = [check for check in checks if check["status"] == "fail"]
    unverified = [check for check in checks if check["status"] == "unverified"]
    preflight_ready = probe.reachable and not blockers
    return {
        "schema": SCHEMA,
        "site": site,
        "pool": pool["name"],
        "sshHost": ssh_host,
        "manifest": {
            "host": pool["host"],
            "purpose": pool["purpose"],
            "platform": pool.get("platform"),
            "partition": pool["partition"],
            "nodeList": pool.get("nodeList", []),
            "allocation": pool["allocation"],
            "overhead": pool["overhead"],
            "workload": pool["workload"],
            "workers": pool["workers"],
            "conversationsPerWorker": pool["conversationsPerWorker"],
            "admissionEnabled": pool["admissionEnabled"],
            "image": pool["image"],
            "runtime": pool.get("runtime"),
        },
        "probe": {
            "reachable": probe.reachable,
            "error": probe.error,
            "fields": probe.fields,
            "nodesSample": probe.nodes_sample,
            "associations": probe.associations,
            "srunHelp": probe.srun_help,
        },
        "placement": (
            {
                "workers": pool["workers"],
                "conversationsPerWorker": pool["conversationsPerWorker"],
                "clusterConversations": pool["workers"] * pool["conversationsPerWorker"],
                "allocationPerWorker": pool["allocation"],
                "workloadPerWorker": pool["workload"],
                "overheadPerWorker": pool["overhead"],
                "workerNodeShares": split_nodes_evenly(pool["nodeList"], pool["workers"])
                if pool.get("nodeList")
                else None,
                **(node_packing(pool, probe.fields) if probe.reachable else {}),
            }
            if pool["purpose"] == "agents"
            else None
        ),
        "checks": checks,
        "blockers": blockers,
        "unverified": unverified,
        "preflightReady": preflight_ready,
        "semantics": "read-only login-node prerequisites; never submits an allocation or proves compute-node attachment",
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--site", choices=("m1", "m2"), default="m1")
    parser.add_argument("--pool", help="ExecutionPool name (default: <site>-agents)")
    parser.add_argument("--host", help="SSH/Teleport host alias (default: m1-1 / m2-1)")
    parser.add_argument("--manifests", type=Path, default=DEFAULT_MANIFESTS)
    parser.add_argument("--ssh-timeout", type=int, default=15)
    parser.add_argument("--json", action="store_true", help="emit only the JSON report")
    parser.add_argument(
        "--probe-output",
        type=Path,
        help="evaluate saved probe output instead of opening SSH (no cluster access)",
    )
    args = parser.parse_args(argv)
    pool_name = args.pool or f"{args.site}-agents"
    ssh_host = args.host or DEFAULT_SSH_HOSTS[args.site]
    try:
        pool = load_pool(args.manifests, pool_name)
        if pool["host"] != args.site:
            raise ValueError(
                f"{pool_name}: manifest host {pool['host']!r} does not match site {args.site!r}"
            )
        if args.probe_output is not None:
            probe = parse_probe_output(args.probe_output.read_text(encoding="utf-8"))
        else:
            probe = ssh_probe(
                ssh_host,
                pool["partition"],
                pool["allocation"]["cpus"],
                pool["allocation"]["memoryGiB"] * 1024,
                args.ssh_timeout,
                node_list=pool["nodeList"],
            )
    except (OSError, ValueError) as error:
        print(f"error: {bounded(error)}", file=sys.stderr)
        return 2
    report = evaluate(pool, probe, site=args.site, ssh_host=ssh_host)
    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
    else:
        print(f"Slurm/Pyxis preflight: {report['pool']} via {ssh_host}")
        print(f"preflightReady={str(report['preflightReady']).lower()}")
        for check in report["checks"]:
            print(f"  [{check['status']:>10}] {check['id']}: {check['detail']}")
        if report["blockers"]:
            print("blockers:")
            for blocker in report["blockers"]:
                print(f"  - {blocker['id']}: {blocker['detail']}")
        if report["unverified"]:
            print("unverified:")
            for item in report["unverified"]:
                print(f"  - {item['id']}: {item['detail']}")
    return 0 if report["preflightReady"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
