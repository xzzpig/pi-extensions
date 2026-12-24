# Automatic npm publishing

## Design contract

Versions and CHANGELOGs remain manually maintained. `versions.json` must match
package manifests before release; CI never writes versions or pushes commits.
Discovery includes public `@xzzpig/pi-*` packages, excluding `pi-components` and
`sandbox-runtime`. Exact versions already on npm are skipped. New releases must
be stable and newer than every stable version in the registry. Network and
permission failures before upload are errors, not evidence that a version is
absent. After a successful npm publish, registry confirmation is best-effort.

Release phases are plan → gates → pack all → validate all → publish in dependency
order → best-effort confirmation. The exact validated tarballs are uploaded; npm does not rebuild
packages at publish time. pnpm pack retains package-specific prepack/postpack and
publishConfig.directory handling, including subagents' dist-pkg and sandbox's
bundled runtime. Private support dependencies are built and tested but never
published. Bundled workspace dependencies need not be separately on npm.

PR jobs have no OIDC permission. Only the trusted main release job receives
`id-token: write`; only the downstream tag job receives `contents: write`. Runs
are serialized and a running release is not cancelled. GitHub-hosted Ubuntu,
pinned Node/pnpm/npm versions and SHA-pinned Actions are used. The workflow
creates annotated version tags, not GitHub Releases or commits.

The publish workflow defaults to dry-run until repository variable
`NPM_AUTO_PUBLISH` is exactly `true`. Review a complete dry-run plan before
setting it. Manual dispatch can restrict package directory names and defaults
to dry-run. No npm uploads are performed during repository implementation.

Release gates include frozen root-lock installation, version and repository
metadata consistency, workspace dependency availability, relevant package checks,
fork-divergence audit and archive checks. Until changes have machine-readable
package scope, any unarchived OpenSpec change blocks release conservatively;
CI never archives a change itself. Exact upstream commits needed by the fork
audit must be available or fetched from the recorded sources, never silently
skipped. After packing, the release gate installs the exact candidate tarballs
and starts each Pi extension entry in an isolated, offline RPC process; a
successful `get_state` response with no extension-load error verifies startup
without a model call. The temporary harness explicitly installs a supported Pi 1.x CLI,
even when every candidate marks its core peer optional. When OPSX is selected,
the smoke test uses Pi 1.5.2 rather than the latest 1.x. Its separate host-peer
checks use `OPSX_TEST_SDK_ENTRY` if provided; otherwise the release command
installs the same fixed SDK in a temporary directory and removes it afterward.
For host-peer tests that create real changes, the workflow installs OpenSpec CLI
2.2.0 under `/tmp` and adds it to `PATH`. This is the single CI and release test
baseline, not a runtime version restriction. At runtime, other versions are used
if their actual CLI commands and outputs satisfy the relevant contracts; they
are not part of ongoing regression testing. GitHub's `RUNNER_TEMP` is under
`/home`, which the planner sandbox hides. This keeps the tests sandboxed without changing
package peer contracts or disabling npm peer checks. Behavior tests requiring
models or interactive TUI remain separate from this unattended package-startup
smoke.

Multi-package npm publishing is not atomic. A failed upload or an observed
registry integrity mismatch stops the release. A successful npm publish counts
as an accepted release: a temporarily invisible version or failed post-upload
query only warns and does not block later packages. There is no visibility
polling loop; one best-effort lookup checks integrity when metadata is available.
Success logs distinguish registry-verified uploads from confirmation-pending
uploads. Re-run failures after investigation: existing exact versions are skipped,
missing versions are retried. An already-published package cannot be overwritten
or rolled back by this workflow.

## One-time setup and rollout

1. Review and merge the workflow with `NPM_AUTO_PUBLISH` unset. Main pushes
   initially validate/pack only. Review the entire pending list in the Actions
   summary and `artifacts/release/plan.json`; this includes **all** unpublished
   local versions, not only the latest commit's changes. Remove unintended
   release preparation before enabling uploads.
2. For each public npm plugin, open Settings → Trusted Publisher and configure
   owner `xzzpig`, repository `pi-extensions`, workflow **filename** `publish.yml`.
   Do not use the display name or ci.yml. No GitHub Environment is configured;
   leave that field empty. If adding one later, match it exactly on npm.
   Enable direct publishing (`Allow npm publish`); stage-only permission is not
   sufficient for this workflow.
3. Confirm the package's repository URL identifies this repository. Upstream
   provenance is retained in subtree records/homepages, not repository.url.
4. Configure publishers only when ready to test: the current npm service requires
   first successful publish of each newly created publisher within two days.
   A dry-run, an existing-version skip or another package's successful upload
   does not validate that package's configuration. Configure packages when their
   next real release is ready; there is no need to bump every package just to
   validate all publishers at once. If expired,
   delete/recreate the configuration. If a new npm package cannot yet be configured,
   its first publication needs a separately authorized authenticated bootstrap;
   do not invent a permanent token fallback or claim OIDC was tested.
5. After reviewing the dry-run and intended package versions, set the repository
   Actions variable `NPM_AUTO_PUBLISH=true`. This enables future **main pushes**.
   For a controlled first release, dispatch publish.yml on main with dry_run=false
   and only set to a single reviewed plugin. Do not push main between enabling the
   variable and that controlled first dispatch unless ready to release all pending
   versions. Disable the variable again if not ready for broad automation.
6. Inspect successful uploads and any best-effort registry confirmation warnings. GitHub-hosted
   runners and npm CLI >=11.5.1 are required by the current npm OIDC service.
   Public-repository/public-package OIDC releases generate provenance automatically.
   No NPM_TOKEN, NODE_AUTH_TOKEN or local npm login is needed for CI publication.
   Do not use npm whoami to test OIDC; it does not validate trusted publishing.
7. Protect main and review workflow/script modifications. Fork PR checks use
   pull_request, not pull_request_target, with read-only permissions. Optional
   environment approvals can be added later, but would require matching npm
   Trusted Publisher settings and change the unattended release experience.

GitHub Actions CI itself and actual OIDC exchange cannot be verified by a local
pack. They require pushing the workflow and a separately authorized real upload.
This implementation never configures external accounts automatically.

## Daily release preparation

- Finish relevant specs and archive active changes; do not let CI archive work.
- Update package.json, CHANGELOG and the package's versions.json entry together.
  Update package-local lock root versions with the appropriate package tool if
  applicable. Fork versions remain independent of upstream version tags.
- Check dependency versions too: workspace:\* becomes an exact current version.
  Changing a dependency without bumping/releasing its consumer does not update an
  already-published consumer. Choose consumer version bumps explicitly.
- Run `pnpm run test:release`, `pnpm run publish:check` and
  `pnpm run publish:pack --only pi-notify` (substitute intended packages).
- Commit/push only with operator authorization. An enabled main workflow discovers
  pending versions, runs gates, packs all, uploads in order and checks integrity
  when registry metadata is available.
- No version change means no new version is published. Existing versions are not
  compared byte-for-byte to the working tree and cannot be overwritten.

## Commands and outputs

```bash
pnpm run publish:check                         # plan only; no build or upload
pnpm run publish:pack --only pi-notify          # gates + pack pending versions; no upload
node scripts/release.mjs --pack --check-all    # full workspace check; no upload
pnpm run test:release                          # isolated release regression tests
# Real local upload; separate explicit authorization + local npm auth required:
# pnpm run publish:all --only pi-notify
```

Use `--only` to restrict normal release planning and packing to the named
plugins. Exact versions already on npm are skipped; if the plan reports
`Pending (0)` in this mode, no tarball was built or startup-tested.
`--check-all` is a separate, workspace-wide verification mode: it packs every
public plugin even if its version is already on npm. The CLI rejects combining
`--check-all` with `--only`. There is no release CLI mode to rebuild a selected
already-published version without expanding the check to the full workspace.

Run commands inside the repository direnv/Nix environment. Linux checks involving
sandbox-runtime additionally need Bun, gcc, strip, static libc/libseccomp development
libraries, bubblewrap, socat, ripgrep and Python. On NixOS, supply these through an
ephemeral shell with a static toolchain (the upstream script invokes `gcc` and
`strip`, so prefixed cross-toolchains need matching aliases). jq and tar are also
required. CI installs its compiler and libseccomp development packages explicitly.

## Local sandbox-runtime checks

After archiving the change, when no other active OpenSpec changes remain, compare
these two runs on a local development machine. Both use the normal archive gate:

```bash
node scripts/release.mjs --pack --check-all                         # strict
node scripts/release.mjs --pack --check-all --local-sandbox-checks  # opt in
```

Only the second command replaces the sandbox-runtime test step. Direct package
tests and default checks remain strict. CI (`CI` or `GITHUB_ACTIONS` set to a
nonempty value other than `false` or `0`), publishing, planning and `--only`
reject this flag. Builds, type checks, other packages, packing, registry lookups,
upstream checks and startup E2E still run normally: this is not an offline mode.

`pnpm run test:release` checks the selection and reporting logic without
requiring a Linux tracer. The CI and publishing GitHub Actions workflows also require
`pnpm run test:sandbox-trace` on Linux. This separate integration gate builds the package, traces both Bun
groups and their descendants with strace, and rejects non-loopback targets.
It requires working sandbox namespaces, socat, curl, ssh, Python 3 and the
seccomp build tools. It does not enable the local flag for a release.

The runner uses a temporary package copy and HOME, isolates control-fd in a
separate Bun process, uses native per-file isolation where supported, and checks Linux prerequisites without changing kernel
settings. It needs a writable temporary directory, `cc` on Linux and `nix-store`
for Nix execution paths. The nested bubblewrap probe is diagnostic only. A
missing listener or tool affects only cases requiring it. Uncertain dependencies
are not skipped.

The opted-in test step never probes or contacts the public Internet, even when
a parent proxy is available. It clears inherited proxy variables in its private
copy. Loopback fixtures still exercise routing, HTTP forwarding, CONNECT,
allowlist denials and authentication. SSH configuration is checked without a
remote handshake. A broken local proxy, an empty denial or a 502 is a failure.

`POLICY SKIP` names each omitted public step. `ENV GAP` identifies missing
local prerequisites. Counts are unique cases per category and a union across
categories, not Bun's skip count. Native skips are not added to either count.
A mixed case can pass its local assertions while omitting a public step.
Only after all gates succeed does the final summary say `部分验证` when either
category is nonempty. Probe errors, crashes, assertions and later gate failures
still exit nonzero. Even zero environment gaps do not prove public connectivity.

Before archive, validate the actual restricted runner and controlled capability
fixtures. Defer the real zero-environment-gap comparison and full public checks
to a capable host and strict CI; do not report them as passed based on fixtures.
Run the two commands above only after **all** active changes are archived.

## Linux sandbox test prerequisites

Both CI and publishing workflows explicitly run `scripts/ci-sandbox-setup.sh` on
the disposable GitHub-hosted Linux runner. It applies the upstream-recommended
AppArmor/user-namespace settings only when the kernel exposes those settings,
verifies successful changes, then exercises nested user/PID/network namespaces
with bubblewrap. A failed update or capability probe stops the job immediately;
there is no `continue-on-error` or blanket ignore. The helper refuses local,
self-hosted and non-Linux environments. Local release commands never invoke it
or change kernel settings.

The Linux release gate for sandbox-runtime runs `build:seccomp` before its
TypeScript build, typecheck and complete tests. `vendor/seccomp/<arch>/apply-seccomp`
is ignored by Git, so a clean checkout must compile it; `tsc` alone cannot create
it. Full-check CI exercises this dependency even when only another plugin changed.
Generated native helpers remain untracked and must not be committed.

Local unit tests mock privileged commands and verify the environment guard,
settings failures, nested namespace preflight and native-build ordering. They do
not substitute for running the full OS suite on the updated GitHub runner.

`artifacts/release/plan.json` records the registry, pending packages and skipped
versions. `artifacts.json` records the verified archive paths, entry counts and
SHA-512 integrity values; each package is packed into a fresh directory. CI
prints its plan and checksums to the run summary. Local artifact paths are not
persistent downloads from GitHub: to inspect archive contents, reproduce the
pack at the same commit. The workflow currently does not upload build artifacts.
Never commit generated archives or authentication state.

## Trace a published version

- **From Actions:** the **Actual npm uploads** summary lists the packages accepted
  by npm in that attempt, with links to the checked-out commit and exact attempt.
  It distinguishes verified registry integrity from confirmation still pending.
  A package packed in a dry-run or skipped because it already exists is not an
  upload. If part of the batch fails, earlier accepted uploads are still listed.
- **From Git:** look up `<plugin-name>@<version>` without the npm scope, for
  example `pi-goal-x@0.12.5`. The annotated tag points at the exact source commit
  and its message includes the originating Action attempt and tarball integrity.
  The tag job runs for newly accepted uploads, even after a later upload in the
  same batch fails. It never tags an observed integrity mismatch, creates
  GitHub Releases, or backfills older versions. Local npm uploads do not create
  these tags. Read a fetched tag with `git show pi-goal-x@0.12.5`.
- **From npm:** versions with provenance already have the original commit and
  workflow attempt in the npm attestation, even when no Git tag exists.

## Recovery and maintenance

- Keep NPM_AUTO_PUBLISH unset/false to disable future uploads. It does not cancel
  a running upload; do not interrupt ongoing publication merely to change policy.
- Re-run a failed main workflow, or dispatch it on main with dry_run=false and
  only set to affected package directory names. Pre-upload registry errors and
  npm publish failures remain hard errors. Post-upload lookup failures only warn;
  they do not mean a successful upload needs to be repeated.
- If package A published and B failed, a rerun skips A and retries B. If registry
  confirmation was pending, allow npm processing to finish and inspect npm before
  retrying. When post-upload metadata is visible, integrity must match the
  validated tarball; a mismatch still fails the release.
- Tag creation can fail independently of npm. Check the **npm publication tags**
  summary. Do not republish or move a conflicting tag. If the tag job can be
  retried with the original publication records, an identical tag is a no-op.
  Otherwise, restore only the missing tag after checking the npm provenance and
  integrity against the original attempt. Use that attempt and commit in the
  annotation, not the SHA of the later recovery run.
- If an existing npm version has bad contents, prepare a **new** version. Do not
  delete/reuse the same version or silently move latest backward.
- All active OpenSpec changes currently block packing/release conservatively.
  Finish and archive them rather than bypassing checks. A future scope index
  could allow unrelated changes without weakening the release rule.
- For a missing fork-audit baseline, release-upstreams.sh fetches its exact commit
  from the source recorded in subtrees/\*.json, without adding remotes or merging.
  A failed fetch fails the gate. Keep maintenance metadata current after syncs.
- Audit Action SHA updates and update pinned Node/pnpm/npm/Bun deliberately.
  Existing local wrapper options --include and arbitrary publish passthrough
  arguments are no longer accepted; default support-library publication remains
  out of scope. --no-sync-versions is accepted as a compatibility no-op because
  the script now validates rather than rewrites versions.json.

References: [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
and the repository's `.agents/skills/pi-publish/SKILL.md`.

## Fork changelog gate

Follow [the fork changelog contract](./fork-changelogs.md): fork releases belong in `FORK-CHANGELOG.md`, selected by `pi.changelogPath`; upstream logs remain unchanged. Run `pnpm run audit:fork-changelogs`. Release planning checks all fork sources (including existing versions), and the pack/upload path validates exact changelog contents in the actual archive. New release versions still require explicit preparation; a source-only repair does not change an installed npm package.
