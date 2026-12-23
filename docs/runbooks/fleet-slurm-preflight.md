# Fleet Slurm/Pyxis preflight for M1 and M2

Use this read-only check before qualifying a Fleet `ExecutionPool` on M1 or M2.
It does not submit a Slurm allocation, change a controller record, start a
worker, or replace the separate compute-node attachment and isolation canaries.

## Current qualification status

As of 2026-12-23, the M1 and M2 `m1-agents`/`m2-agents` pools and the
`laptop-container` pool are qualified for the `homeric-fleet-container` target.
The qualification recorded 108 concurrently active sessions across 48 M1, 48 M2,
and 12 laptop agents, 108/108 complete role artifacts, and 108/108 completed
primary work outcomes. Re-run this preflight after any node, image, account, or
manifest change. `homeric-fleet-native` remains disabled because the native
macOS laptop profile is not qualified. Admission in the source manifest does not
replace the preflight or its separate attachment and isolation canaries.

1. Authenticate the operator SSH/Teleport session for the cluster. The probe
   uses the existing `m1-1` and `m2-1` SSH aliases (or an explicit `--host`)
   with `BatchMode=yes`, so an expired certificate fails without prompting.
2. Ensure the Myrmidons dataset is available at `provisioning/Myrmidons`.
   The default pool is `m1-agents` for site `m1` and `m2-agents` for site `m2`.
3. Run the preflight:

   ```sh
   just fleet-slurm-preflight m1
   just fleet-slurm-preflight m2
   ```

   For machine-readable output or a non-default host/pool:

   ```sh
   just fleet-slurm-preflight m1 --json
   just fleet-slurm-preflight m2 --host m2-3 --pool m2-agents
   ```

4. Read the checks. The probe reports partition availability, scheduler tools,
   candidate nodes whose total CPU/memory match the manifest allocation, user
   partition associations, Pyxis `srun` container flags, `enroot`, the login-node
   platform, and manifest admission/image policy. When the pool sets
   `spec.slurm.nodeList`, the node counts and `node_list_available` check are
   restricted to those exact nodes; missing listed nodes fail the preflight.
   The probe also enforces the Slurm agent budget of at least 1 CPU and 2 GiB per
   conversation (`manifest_agent_budget`) and reports per-node packing
   (`node_packing_capacity` and the `placement` object): minimum node CPU/memory,
   maximum agents per node at that ratio (for example 96 on a 96-CPU M1 node and
   128 on a 128-CPU M2 node), workers per node, and how many nodes the cluster
   target needs. When `spec.slurm.nodeList` is set, `placement.workerNodeShares`
   splits the configured nodes into disjoint equal shares for the workers; extra
   nodes go to earlier workers when the count is not divisible. The login-node
   `srun` help check cannot prove Pyxis availability on every compute node, so no
   cluster software installation is needed or assumed: keep `nodeList` limited to
   existing Pyxis-capable nodes. A non-zero exit means at least one check failed.
   Exit code 2 means the manifest or arguments were invalid.
5. Do not treat a passing login-node preflight as worker qualification. The
   report marks `compute_node_attachment` as unverified; compute-node
   reachability, allocation-local gateway attachment, image isolation, provider
   authentication, and real worker sessions remain separate acceptance gates.
6. Correct every blocker in the owning component or manifest. If the probe
   cannot reach the login host, refresh the operator Teleport session and rerun
   step 3. Do not bypass the check by switching to an unpinned image or enabling
   admission in the local manifest to make the report pass.
