# Changelog

All notable changes to Odysseus are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

---

## [Unreleased]

## [0.5.3] - 2026-12-28

### Changed
- The top-level installer rebuilds from the latest component releases,
  including Mnemosyne v3.3.0.

## [0.5.2] - 2026-12-28

### Changed
- The top-level installer rebuilds from the latest component releases,
  including Keystone v0.1.3.

## [0.5.1] - 2026-12-26

### Added
- Fleet Slurm preflight projects and checks node lists (#564).
- Fleet web accepts the validated Codex 0.179.0 runtime (#566).
- Per-conversation agent budgets and node packing validation (#567).

### Changed
- Myrmidons provisioning pins advance to the Fleet images (#570).
- The top-level installer rebuilds from the latest component releases,
  including Scylla v0.2.2.

### Fixed
- Worker supervision reserve is counted in the agent budget (#568).

## [0.5.0] - 2026-12-18

### Added
- Top-level release installer: `scripts/release/build_installer.py` bundles the latest published release artifacts from every component repository into `odysseus-installer-<version>.tar.gz` with per-component metadata, checksum verification, and an install script. The tag release workflow builds and attaches the installer and its `.sha256` checksum.

### Security

- NATS leaf and server configs now require authentication (fail-closed) on
  both client and leafnode listeners; `tools/validate-nats-auth.sh` validator
  gate wired into CI on `pull_request`. See ADR-009 (issue #176).

### Added
- `install.sh` and `install_dev.sh` bootstrap scripts with container-based CI
  validation (#260, #265).
- E2E CI harden-job verification script (#276).
- Unified org ruleset source-of-truth, tooling, and per-repo ruleset configs.
- Unified required-checks workflow at the meta-repo level.
- `.gitignore` entry for `scheduled_tasks.lock`.
- Scheduled submodule-drift detection: `.github/workflows/submodule-update-check.yml`
  (weekly + manual), `scripts/check-submodule-drift.sh`, and the
  `just check-submodule-drift` recipe. Detects stale submodule pins and opens a
  draft (never auto-merged) bump PR (#46).
- Ecosystem health dashboard: `.github/workflows/ecosystem-health.yml` (weekly +
  manual), `scripts/ecosystem-health.sh`, `docs/ecosystem-status.md`, and the
  `just ecosystem-health` / `just ecosystem-health-update` recipes. Reports each
  repo's default branch, standard-file presence, CI status, and last commit (#45).

### Changed
- Bumped `ProjectArgus` submodule pin through Atlas M2/M3/M4/M5/M6 and
  v0.2.0 security patch (#266, #268, #269, #272, #273, #275).
- Refreshed submodule pins to latest `main` SHAs on 2026-05-03, 2026-05-06,
  and 2026-05-09 (#259, #274, #277).
- Extended CI workflow with markdownlint, pixi, justfile, and symlink checks
  (#22, #256).
- Reformatted ADRs to 80-char line limit and replaced markdownlint config.
- Sharpened `docs/architecture.md` ProjectMnemosyne (skills marketplace / team-
  knowledge store) and ProjectOdyssey (Mojo ML training framework) descriptions
  to match their stabilized scope (#3).

### Security
- Branch protection: require 1 approving review on `main` across all four canonical rulesets (closes #178).

### Fixed
- GitHub ruleset configs now match the enforcing live state: `repo-ruleset.json`
  and `org-ruleset.json` set `"enforcement": "active"` (#177), preventing an
  idempotent re-apply from downgrading the live repo ruleset back to `evaluate`.
  Corrected `org-ruleset.json` contexts to the canonical bare-name +
  `integration_id` form. Added `repo-ruleset-evaluate.json` + `--evaluate`
  apply flag so the evaluate-mode rollback path is preserved.
- `install.sh` now extends `PATH` before Phase 1 detection so prior-installed
  tools are found (#271).
- CI: skip `ProjectOdyssey` in idempotent-build when Podman is unavailable
  (#262).
- CI: install `just` in build, update trivy, replace gitleaks-action (#254).
- CI: harden Odysseus workflow and split harden checks into a dedicated job
  per issue #22 spec.

---

## [0.4.0] - 2026-03-29

### Changed
- Rewrote `docs/architecture.md` to reflect post-ADR-006 state: ai-maestro removed as active
  component, ProjectAgamemnon + ProjectNestor + ProjectCharybdis documented with accurate roles,
  Keystone transport layer detailed, NATS subject schema table added.
- Updated `CLAUDE.md` structure tree: added ADR-005 and ADR-006, refreshed submodule descriptions.
- Updated runbooks to replace all ai-maestro references with Agamemnon equivalents.

### Added
- ADR-006: Decouple from ai-maestro (full migration rationale and decisions).
- Submodules: `control/ProjectAgamemnon`, `control/ProjectNestor`, `testing/ProjectCharybdis`.
- Architectural analysis reports: `docs/odysseus-ruflo-analysis.md`, `docs/odysseus-ai-maestro-analysis.md`.

### Removed
- `infrastructure/ai-maestro` submodule removed per ADR-006.

---

## [0.3.0] - 2026-03-27

### Added
- `.claude/settings.json`: enable `hephaestus@ProjectHephaestus` plugin for Claude Code sessions.

---

## [0.2.0] - 2026-03-23

### Added
- `.github/workflows/ci.yml`: CI workflow that validates YAML/JSON in `configs/` on every push and PR.

---

## [0.1.1] - 2026-03-16

### Fixed
- Corrected ProjectKeystone and ProjectHephaestus documentation.
- Documented NATS subject schema.
- Added justfile recipes for infrastructure and provisioning services.

---

## [0.1.0] - 2026-03-15

### Added
- Initial Odysseus meta-repo scaffold.
- Architecture Decision Records: ADR-001 through ADR-005.
- Runbooks: add-new-host, add-new-agent-type, disaster-recovery.
- Nomad configs: `configs/nomad/client.hcl`, `configs/nomad/server.hcl`.
- NATS configs: `configs/nats/server.conf`, `configs/nats/leaf.conf`.
- `justfile` with bootstrap, status, apply-all, and service-start recipes.
- `pixi.toml` with `just` dependency.
- Local dev symlinks for all submodule paths (dev convenience, not portable).

[Unreleased]: https://github.com/HomericIntelligence/Odysseus/compare/v0.5.3...HEAD
[0.5.3]: https://github.com/HomericIntelligence/Odysseus/releases/tag/v0.5.3
[0.5.2]: https://github.com/HomericIntelligence/Odysseus/releases/tag/v0.5.2
[0.5.1]: https://github.com/HomericIntelligence/Odysseus/releases/tag/v0.5.1
[0.5.0]: https://github.com/HomericIntelligence/Odysseus/releases/tag/v0.5.0
