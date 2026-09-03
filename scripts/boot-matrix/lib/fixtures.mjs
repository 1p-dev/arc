/**
 * Builds one shape's fixture tree on the host, ready to bind-mount.
 *
 * Usage:  node fixtures.mjs <shape> <fixtureRoot>
 *
 * Shapes and what each one models -- see scripts/boot-matrix/README.md for the
 * approximations each fixture makes and why.
 */
import fs from "node:fs";
import path from "node:path";

const [, , shape, root] = process.argv;
if (!shape || !root) {
  console.error("usage: fixtures.mjs <tenant171|tenant-fresh|fresh|baremetal> <fixtureRoot>");
  process.exit(2);
}

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, "utf-8");
}

function writeJson(file, value) {
  write(file, `${JSON.stringify(value, null, 2)}\n`);
}

fs.rmSync(root, { recursive: true, force: true });

/**
 * A tenant as it stood at v0.3.171, pre-plugin-migration.
 *
 * The split layout the 2026-09-01 fleet survey found: the live config under
 * the chart-pinned state dir (/data/state), a SECOND config tree under the
 * PVC home (/home/node/.openclaw) that the search-indexer is pointed at, four
 * `/app/...` plugin load paths, the team-orchestration activation records the
 * retirement scrub removes, an installs record in the old `{version}`-only
 * shape (no `source` -- the required-field violation that was the 1.1 matrix's
 * F1 crash-loop), agents still in `agents.list`, and workspaces carrying
 * persisted absolute paths in both the gateway and the Fold spelling.
 */
function tenant171() {
  const state = path.join(root, "state");
  const home = path.join(root, "home");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  writeJson(path.join(state, "openclaw.json"), {
    // `gateway.mode: local` is what the shipped tenant seed
    // (ops/deploy/openclaw.json) writes on a tenant's very first boot, so
    // every live tenant carries it. Without it the gateway refuses to start
    // and the boot never reaches the reconcile.
    gateway: { mode: "local" },
    agents: {
      defaults: {},
      // Pre-agent-files: the registry still lives in the root document, and
      // the boot's agent-files migration must move it out.
      list: [
        { id: "main", name: "main", workspace: "/home/node/.openclaw/workspaces/main" },
        { id: "bay", name: "bay", workspace: "/home/node/.openclaw/workspaces/bay" },
      ],
    },
    logging: { level: "info" },
    plugins: {
      load: {
        paths: [
          "/app/team-orchestration",
          "/app/dist/extensions/whatsapp",
          "/app/easy-models",
          "/app/email",
        ],
      },
      entries: { "team-orchestration": { enabled: true } },
      // The old shape: no `source`. Required today, so the boot's FIRST config
      // read has to salvage it before the reconcile can scrub the record.
      installs: { "team-orchestration": { version: "0.3.171" } },
      allow: ["team-orchestration", "whatsapp", "email", "easy-models"],
    },
  });

  // The state-tree merge has already run on a tenant that has been live since
  // 0.3.171; without its marker the container pre-flight would unify the two
  // config trees below and the shape would stop modelling a live tenant.
  writeJson(path.join(state, ".state-merge-v2.done"), {
    completedAt: "2026-01-01T00:00:00.000Z",
  });

  // The survey's side-finding: a second config tree under the PVC home, which
  // the chart points the search-indexer at. The jump must not touch it.
  write(path.join(home, "openclaw.json"), '{"probe":"indexer"}\n');

  // Workspaces with content, and persisted absolute paths in both spellings a
  // 171 tenant carries: the gateway's own (/home/node/.openclaw/workspaces/...)
  // and the one Fold sees for the same directory (/data/workspaces/...).
  write(path.join(home, "workspaces", "main", "SOUL.md"), "# soul\n");
  write(path.join(home, "workspaces", "main", "notes", "brief.md"), "tenant note\n");
  write(path.join(home, "workspaces", "bay", "README.md"), "# bay\n");
  writeJson(path.join(home, "workspaces", "bay", "fold-binding.json"), {
    // A memory_systems-shaped row as a tenant artefact: the gateway spelling
    // it was written with, and the Fold spelling of the same directory.
    system_root: "/home/node/.openclaw/workspaces/bay",
    fold_root_path: "/data/workspaces/bay",
  });
}

/**
 * A brand-new install on a home-default layout: an empty home, no config, no
 * state. Nothing here is seeded -- the point of the shape is that the boot
 * itself decides the names, and the canon resolver's fresh-install default is
 * the Easy one.
 *
 * The k8s equivalent is `tenant-fresh` below, which is a different question:
 * there the config file is seeded by the container pre-flight before any
 * gateway exists, so it is the PRE-FLIGHT's answer that decides the name, not
 * the resolver's.
 */
function fresh() {
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
}

/**
 * A brand-new k8s TENANT: both chart-owned roots present and empty.
 *
 * The layout is `tenant171`'s exactly -- the PVC home bind-mounted at
 * `/home/node/.openclaw`, the state dir bind-mounted at `/data/state` and
 * env-pinned by the image -- with nothing in either. That is what a tenant
 * provisioned today looks like on its first boot, and it is a different
 * question from the home-default `fresh` shape: here the container pre-flight
 * (`plugin/scripts/docker-setup.mjs`) seeds a config from the shipped
 * `/app/deploy` template BEFORE the gateway runs, so the name the pre-flight
 * chooses is the name the resolver then finds and agrees with for the life of
 * the install.
 *
 * Until 2026-09-03 that name was hardcoded to the legacy one, so a fresh tenant
 * was born on it whatever the resolver would have chosen. The pre-flight now
 * asks the canon, and this shape is what proves it end to end.
 *
 * The mounted home keeps the name the CHART gives it: nothing in the container
 * may rename a mountpoint, and the 1.1 ruling leaves that to infra. What this
 * shape asserts about the home is only that nothing new appears beside it.
 */
function tenantFresh() {
  fs.mkdirSync(path.join(root, "state"), { recursive: true });
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
}

/**
 * A migrated bare-metal host: a REAL `~/.openclaw` with no path
 * env pinning it and no kernel mountpoint under the home, which is the only
 * layout the Easy-name alias step is allowed to write to. `/home/node` is the
 * bind mount, so `~/.openclaw` inside it is an ordinary directory.
 */
function baremetal() {
  const home = path.join(root, "home");
  const old = path.join(home, ".openclaw");
  fs.mkdirSync(old, { recursive: true });

  writeJson(path.join(old, "openclaw.json"), {
    gateway: { mode: "local" },
    agents: {
      defaults: {},
      list: [{ id: "main", name: "main", workspace: "/home/node/.openclaw/workspaces/main" }],
    },
    logging: { level: "info" },
    plugins: {
      load: { paths: [path.posix.join("/home/node/.openclaw", "extensions", "team-orchestration")] },
      entries: { "team-orchestration": { enabled: true } },
      installs: { "team-orchestration": { version: "0.3.171" } },
      allow: ["team-orchestration"],
    },
  });
  write(path.join(old, "workspaces", "main", "SOUL.md"), "# soul\n");
  writeJson(path.join(old, "workspaces", "main", "fold-binding.json"), {
    system_root: "/home/node/.openclaw/workspaces/main",
    fold_root_path: "/data/workspaces/main",
  });
}

const builders = { tenant171, "tenant-fresh": tenantFresh, fresh, baremetal };
const builder = builders[shape];
if (!builder) {
  console.error(`unknown shape: ${shape}`);
  process.exit(2);
}
builder();
process.stdout.write(`${root}\n`);
