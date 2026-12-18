# Linux x86-64 release rollout status

Status is recorded from inspected repository state and CI evidence. A repository
is **implemented** only after its release config, caller workflow, and local or
CI dry-run evidence are present.

| Repository | Status | Evidence | Remaining operator action |
|---|---|---|---|
| Proteus | Merged | PRs #273, #274, #275, #276, #279 and #280 merged: reusable workflow, strict config/version preflight, artifact checksums/manifest, OCI digest publish, draft/readback, caller-side PyPI pattern, and dynamic command-derived versions. `tests/unit/test_release_tooling.py` passes (44 tests) and `package-linux-x86` dry-run is green. | Configure protected tags/environments; cut a real tag |
| Telemachy | Merged | PR #378: shared sdist/wheel release, same-repository PyPI OIDC publish job, changelog contract check. Shared dry-run green. | Cut v0.1.0 tag after changelog/version promotion |
| Keystone | PR #706, all checks green | PR checks: 34 success, 3 skipped; shared x86-64 CPack DEB/RPM/TGZ/ZIP build plus static development package smoke passed; release-please `workflow_call` adoption and merge-queue checks included. | Merge queue completion; configure `release` environment; release-please tag |
| Mnemosyne | Merged | PR #4363: shared portable skills archive release with contract validation. Shared dry-run green. | Cut next version tag |
| Myrmidons | Merged | PR #800: shared portable dataset snapshot release with smoke verification. Shared dry-run green. | Cut next version tag |
| Hermes | Merged | PR #787: shared Python distribution release; GHCR image remains tag-published by `publish.yml` with provenance. Shared dry-run green. | Cut next version tag |
| Agamemnon | Merged | PR #540: shared Python client/orchestration distributions + `linux/amd64` image release; old tag-only publishers removed. Shared Python+OCI dry-run green. | Verify PyPI trusted publisher matches `python-client-release.yml` / `pypi` env; cut tag |
| Nestor | PR #178, all checks green | PR checks: 38 success, 3 skipped. Shared `linux/amd64` `nestor-agent` image release with clean-install health smoke; manual/tag publishing removed from `docker-publish.yml` while required dry-run checks remain. Shared dry-run green. | Independent review/merge (repo policy forbids self-merge); configure `release` environment; cut tag |
| Argus | PR #679, all checks green; review required | PR checks: 32 success, 2 skipped. Shared exporter-bundle packaging dry-run green; existing tag release retained for exporter bundle and Atlas image. | Independent review and merge; cut tag |
| AchaeanFleet | Merged | PR #853: shared OCI dry-run for base-independent images; existing tag vessel matrix retained. Shared dry-run green (55 success; one optional vessel-image check remains a pre-existing main failure). | Cut tag; retag/review the existing atlas vessel failure separately |
| Charybdis | Merged | PR #396: shared x86-64 CLI archive dry-run; existing multi-arch container/provenance tag release retained. Shared dry-run green. | Cut tag |
| Scylla | Merged | PR #2131: shared wheel/sdist packaging dry-run; tag release attaches smoke-installed distributions and SHA256SUMS while retaining PyPI OIDC policy; repaired the duplicate required `release` job and markdown spacing in preserved issue-2050 notes. Shared dry-run green. | Cut tag |
| Athena | Blocked by repository policy | PR #447 closed: Athena's Actions allowlist blocks external Proteus reusable workflows (`startup_failure`, empty `referenced_workflows`). Existing signed-tag, plugin-release, and npm provenance path retained as the documented equivalent. | Do not change allowlist without an explicit policy decision; cut tag with existing `release.yml` |
| Odysseus | Merged | PR #558 (Closes #559): release contract/runbook, Fleet web `linux/amd64` OCI image preserving the loopback-only listener invariant, shared tag release path, preserved canonical `release` dry-run, and updated workflow-permission contract test. Shared dry-run green. | Cut tag; configure release/tag protections |
| Odyssey | PR #5872, 57 checks green, 1 pending | Platform-tagged `manylinux_2_39_x86_64` wheel with release-version sync and smoke install; source-archive packaging dry-run green; existing tag release retained. | Mojo Package Compilation completion; merge; cut tag and verify Mojo release job |
| Hephaestus | PR #3985, mostly green | Shared packaging dry-run using command-derived dynamic versions; wheel/sdist x86-64 install smoke; workflow inventory updated; DCO-signed and linked to issue #3984; existing protected PyPI/docs tag release retained. | Finish queued check(s); merge; cut tag |

## Verification evidence

- **Shared tooling unit tests:** `python3 -m pytest tests/unit -q` in Proteus
  passed 44 tests, including config validation, version/tag preflight, command
  versions, artifact staging/collection, manifest/checksum verification, OCI
  plan extraction, and readback checks.
- **Workflow linting:** `actionlint` reported no errors on the reusable
  workflow, caller workflows, and modified release workflows.
- **Config preflight audit:** all 15 repositories with a `.release/linux-x86.json`
  passed the Proteus `release_config.py preflight --mode dry-run` check
  (Odysseus Fleet version 0.1.1; Keystone 0.1.0 with CPack; Odyssey 0.3.0;
  Hephaestus dynamic version via `git describe`).
- **Shared dry-run CI evidence:** successful PR/main packaging dry-runs were
  observed for Proteus, Telemachy, Keystone, Mnemosyne, Myrmidons, Hermes,
  Agamemnon, Nestor, Argus, Charybdis, AchaeanFleet, Scylla, Odysseus, Odyssey,
  and Hephaestus. Athena is the sole exception and is blocked by its Actions
  allowlist as documented above.
- **No real releases were cut** by this rollout. Protected tag creation,
  environment configuration, and release verification remain operator actions.

## Manual release procedure

1. Bump the repository's authoritative version sources and update its changelog.
2. Merge the change through the repository's normal review and merge queue.
3. Create a protected tag matching the release pattern on the merged commit.
4. Confirm the tag workflow publishes the draft, all expected assets and image
   digests, and the final readback verification.
5. Do not move a tag to repair a release. Fix forward with a new tag.

## Known boundaries

- PyPI Trusted Publishing rejects reusable workflows as the publisher. Repos
  that publish to PyPI keep a same-repository `publish-pypi` job that consumes
  the shared workflow's `linux-x86-pypi-*` artifacts.
- Release-please creates tags/releases with `GITHUB_TOKEN`, which cannot trigger
  a separate `push.tags` workflow. Keystone therefore invokes the shared
  workflow with `workflow_call` and `existing_release: true`.
- Repos with existing policy gates that assert their legacy tag workflow shape
  (Scylla, Athena, Charybdis, AchaeanFleet, Argus, Odyssey, Hephaestus) keep
  their tag publisher and add the shared packaging dry-run on PR/main.
- Odysseus Fleet web deliberately keeps its loopback-only HTTP listener; the
  container smoke test runs inside the container network namespace.
- Real tag creation, environment protection, and protected-tag rulesets remain
  operator actions; no tag or published release is created by this rollout.
