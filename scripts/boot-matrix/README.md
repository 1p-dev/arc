# boot-matrix -- the tenant boot rehearsal

The operator's condition for a release is one sentence: **existing tenants on
0.3.171 and later will all update seamlessly.** This harness proves it in
Docker, at a named commit, with one command, against the real gateway.

```
bash scripts/lock.sh run --for 60 test-runner "boot matrix" -- bash scripts/boot-matrix/run.sh
```

That builds the image from the checked-out tree, boots each of the three shapes
twice, and prints a PASS/FAIL table. It exits non-zero if any check fails. The
last line names the run directory, under `.local/boot-matrix/<stamp>-<sha>/`,
which holds every log, snapshot and probe the verdicts were read from.

To rehearse a specific commit, check it out (a worktree is fine) and run the
command from that tree: the run directory and the image tag are both keyed to
`git rev-parse --short HEAD`.

Useful flags: `--shape tenant171|fresh|baremetal` (one shape), `--no-build`
(reuse an image already tagged for this sha), `--keep` (leave the fixtures and
containers in place for inspection), `--out <dir>`, `--image <tag>`.

A docker build is a heavy process on a shared box. Take the test-runner lock
around the whole run, as above, and say how long you will hold it.

## The three shapes

| Shape | Models | Boots with |
|---|---|---|
| `tenant171` | A k8s tenant's PVC as it stood at v0.3.171, booting the current image | the shipped `CMD` (`sh /app/deploy/start.sh`) |
| `fresh` | A brand-new tenant: both persistent roots empty | the shipped `CMD` |
| `baremetal` | A migrated bare-metal host: a real `~/.openclaw`, no path env, no mountpoint | the systemd-unit entry (`node /app/openclaw.mjs gateway`) |

The two home-default shapes bind **loopback**. A non-loopback bind refuses to
start without `gateway.controlUi.allowedOrigins`, which the tenant seed carries
and a bare install does not; that refusal is the gateway working as designed and
has nothing to do with a boot rehearsal. `/health` is polled from inside the
container either way.

Each shape boots **twice** over the same persistent volumes. The first boot has
to converge; the second has to change nothing.

### `tenant171`

The fixture is the split layout the 2026-09-01 fleet survey found on real
tenants: the live config at `/data/state/openclaw.json`, a second config tree
at `/home/node/.openclaw/openclaw.json` that the chart points the
search-indexer at, four `/app/...` plugin load paths, the team-orchestration
entry/install/allow records the retirement scrub removes, an installs record in
the old `{version}`-only shape, agents still in `agents.list`, and workspaces
carrying persisted absolute paths in both the gateway spelling and the Fold
spelling (`/data/workspaces/...`).

Both persistent roots are bind mounts, and the image itself pins the state dir
(`ENV EASY_STATE_DIR=/data/state`), so the Easy-name alias step is refused on
each of its two independent conditions -- mountpoint and env-pin -- exactly as
it is on a real tenant.

Checks: one boot converges (config guard non-fatal on the source-less installs
record, retirement scrub, retired load paths dropped, agent-files migration);
health ready; the Easy-name step is a structural no-op (no `~/.easy`, no
`easy.json`, no links created, no Easy spelling anywhere in the persisted
config, every tenant-owned artefact byte-identical); zero `[easy-name-split]`
and zero `[easyclaw-load-path]` notices; the second boot is a no-op (config
byte-identical, no `Config overwrite` line, no new links, no Easy-named entry).

### `fresh`

Empty `/data/state` and `/home/node/.openclaw`. Checks: the install is born on
`/data/state/easy.json` with no `openclaw.json` beside it; no legacy-named
entry is created anywhere in either root; the second boot is a no-op.

One recorded exception is reported as **KNOWN**, never hidden: the
per-workspace state directory is still named `.openclaw`
(`WORKSPACE_STATE_DIRNAME` in `runtime/src/canon/paths.ts`), so a fresh install
creates one inside its default workspace and one inside each named workspace.
Found by the 1.1 matrix on 2026-09-02 (F5); owned by the workspace-naming work.
The exception is scoped to exactly those two roots -- a `.openclaw` anywhere
else in a fresh tree fails.

### `baremetal`

`/home/node` is the bind mount, so `~/.openclaw` inside it is an ordinary
directory on the same device -- the only layout the alias step is allowed to
write to. Every path env is emptied, and `OPENCLAW_BUNDLED_PLUGIN_ROOT` points
at an empty directory baked into the image, because a bare-metal host has no
`/app` for the container-shaping probe to find. That is the same fixture
condition the shipped unit spec uses for its bare-metal case
(`runtime/src/gateway/easy-rename-171-jump.test.ts`).

Checks: the alias links are created with **relative** targets (`~/.easy ->
.openclaw`, `easy.json -> openclaw.json`); the shipped resolver answers the
Easy spelling after the boot and the legacy one before it (the control); all
four spellings of the config file are the same inode; the retirement scrub ran;
the second boot is a no-op.

## The image

`scripts/boot-matrix/Dockerfile` reproduces the production `Dockerfile`'s
`runtime-build` -> `runtime-assets` pair verbatim and assembles the same `/app`
layout and boot-relevant ENV on top of a **public** `node:24-bookworm` base.

The production image pulls two private ghcr images (`claw-bin`,
`easy-vault-bin`). A development box has no pull rights for them, and BuildKit
resolves every `FROM` before it prunes the graph, so `--target runtime-assets`
against the production file fails there. CI exercises those stages at tag time.

Deliberately absent from the rehearsal image, and why none of it changes a boot
verdict: the claw and easy-vault binaries (start.sh degrades to a warning and
the gateway boots without the broker), chromium / playwright / acpx / mcporter
/ uv (agent runtime tooling, reached long after readiness), sshd and the
sandbox agent runtime (start.sh warns and continues), and `pnpm typecheck`
inside the build (the lane ladder runs the host's typecheck; repeating it here
costs minutes and proves nothing about boot).

Keep this Dockerfile diffable against the production one. Any other divergence
is a defect in the harness.

## What the fixtures approximate

- **The vault installation profile.** `start.sh` classifies a marker-less
  volume, and an empty one is classified `vault-native`. The `easy-vault`
  broker binary is private and absent here, so the vault-native branch has no
  broker to talk to. CI's image build is where that pairing is exercised.
- **The state-tree merge marker.** The `tenant171` fixture carries
  `/data/state/.state-merge-v2.done`. That is a fact about the fleet rather
  than an approximation: the marker landed in 054e616e4 (2026-07-27) and
  v0.3.171 was tagged on 2026-08-24, so every tenant live at 0.3.171 has
  already run that merge. Without it the container pre-flight would unify the
  two config trees and the shape would stop modelling a live tenant. (A
  marker-LESS PVC is a different question, recorded as the 1.1 matrix's F3.)
- **The Fold-shaped row.** The real row lives in a SQLite table the boot itself
  creates, so a fixture cannot seed it before the schema exists. The shapes
  carry the same spelling in the persisted agent registration and in a
  tenant-authored `fold-binding.json` artefact, and the check is byte-identity
  of every persisted absolute path.
- **The `fresh` shape starts with `--allow-unconfigured`.** There is no config
  yet to carry `gateway.mode: local`, which is the point of the shape: the
  startup-auth persist is what CREATES the config, and the name it creates is
  the resolver's fresh-install default.
- **The bare-metal shape runs in a container.** `/home/node` is a bind mount,
  so the home itself is a device boundary; the state dir inside it is not,
  which is the condition the alias step actually tests.

## The evidence

Per shape, under the run directory:

| File | What it is |
|---|---|
| `fixture-listing.txt` | the fixture tree as built, before any boot |
| `boot1.log`, `boot2.log` | the container's own output, verbatim |
| `ready1.txt`, `ready2.txt` | readiness verdict, `/health` status, seconds, settle time |
| `state1.txt`, `state2.txt` | container exit code / running / OOM-killed |
| `probe-before.json`, `probe-after-boot1.json`, `probe-after-boot2.json` | the shipped resolver's answer, every spelling's lstat/readlink/inode, and the config bytes |
| `snapshot-before.json`, `snapshot-after-boot1.json`, `snapshot-after-boot2.json` | content-addressed tree snapshots of both persistent roots |
| `diff-boot1-boot2.json` | the non-volatile rows the second boot changed |
| `../checks.json` | every verdict row with its detail and its evidence file |

`bash scripts/boot-matrix/check.test.sh` is the harness's own test: it
synthesises an evidence directory and runs the verdict logic over it, with no
Docker involved. It pins the failure mode a checker of this kind actually has --
reporting a clean no-op because it read NOTHING (two missing probes compare
equal to each other; a missing snapshot is not an empty diff) -- plus one row
per criterion that must fail, and the passing set as the control for all of
them. Run it after any change to `lib/check.mjs`.

`lib/check.mjs` holds the pass criteria. Rows it treats as legitimately
rewritten on every boot (the databases, logs, caches, the tools skeleton) are
listed in one `VOLATILE` table there; a no-op criterion never widens that table
silently, and the full diff is written out regardless.
