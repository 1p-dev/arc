import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const startShPath = resolve(repoRoot, "..", "deploy", "start.sh");
const dockerfilePath = resolve(repoRoot, "..", "Dockerfile");
const sandboxAgentPath = resolve(repoRoot, "scripts", "sandbox-agent.sh");

async function readStartSh(): Promise<string> {
  return await readFile(startShPath, "utf8");
}

/** A shell function body, from `name() {` to the closing brace in column 0. */
function extractFunction(startSh: string, name: string): string {
  const open = startSh.indexOf(`${name}() {`);
  if (open === -1) {
    throw new Error(`function ${name} not found in start.sh`);
  }
  const close = startSh.indexOf("\n}", open);
  if (close === -1) {
    throw new Error(`function ${name} is unterminated`);
  }
  return startSh.slice(open, close + 2);
}

/** The chowned dir list, sliced out of the tools block. */
function toolsChownBlock(startSh: string): string {
  const chownStart = startSh.indexOf("chown node:node \\");
  const chmodStart = startSh.indexOf('chmod 700 "$SERVICE_CREDENTIALS_DIR"', chownStart);
  return startSh.slice(chownStart, chmodStart);
}

/**
 * Top-level directory names the Dockerfile parks under $PLAYER_ONE_TOOLS, read off its
 * `ENV` lines. `PATH` is composed from the others, and bare `${PLAYER_ONE_TOOLS}` (with
 * no trailing segment) names the root itself, so neither contributes a name.
 */
function declaredToolPrefixes(dockerfile: string): string[] {
  const names = new Set<string>();
  for (const [, name, rawValue] of dockerfile.matchAll(/^ENV\s+([A-Z0-9_]+)=(.+)$/gm)) {
    if (name === "PATH" || name === "PLAYER_ONE_TOOLS") {
      continue;
    }
    const segment = /^"?\$\{PLAYER_ONE_TOOLS\}\/([^/"\s:]+)/.exec(rawValue);
    if (segment) {
      names.add(segment[1]);
    }
  }
  return [...names].toSorted();
}

/**
 * Guards the boot-time ownership of the persistent tools tree (issue #300).
 *
 * A tenant could not install `@openai/codex` because
 * `/data/state/tools/npm/lib/node_modules` was root-owned: start.sh chowned the
 * npm prefix root but nothing below it, and the recursive volume sweep that would
 * have caught the drift is marker-gated to once per PVC.
 */
describe("deploy/start.sh persistent tool ownership", () => {
  it("creates npm's global prefix skeleton, not just the manager root", async () => {
    const startSh = await readStartSh();
    const mkdirStart = startSh.indexOf("mkdir -p \\");
    const chownStart = startSh.indexOf("chown node:node \\", mkdirStart);

    expect(mkdirStart).toBeGreaterThan(-1);
    expect(chownStart).toBeGreaterThan(mkdirStart);

    // npm resolves NPM_CONFIG_PREFIX to <prefix>/lib/node_modules and <prefix>/bin.
    // Creating them here means npm never has to, so a root actor cannot own them.
    const mkdirBlock = startSh.slice(mkdirStart, chownStart);
    expect(mkdirBlock).toContain('"$TOOLS_ROOT/npm/lib/node_modules"');
    expect(mkdirBlock).toContain('"$TOOLS_ROOT/npm/bin"');
  });

  it("chowns every level of the npm prefix to node", async () => {
    const startSh = await readStartSh();
    const chownBlock = toolsChownBlock(startSh);

    // An intermediate left out here is exactly the #300 gap: `npm` was owned,
    // `npm/lib` and `npm/lib/node_modules` were not.
    for (const dir of [
      '"$TOOLS_ROOT/npm"',
      '"$TOOLS_ROOT/npm/lib"',
      '"$TOOLS_ROOT/npm/lib/node_modules"',
      '"$TOOLS_ROOT/npm/bin"',
    ]) {
      expect(chownBlock).toContain(dir);
    }
  });

  it("repairs a broken npm package deeply, but only scans package roots", async () => {
    const startSh = await readStartSh();
    expect(startSh).toContain('if ! reclaim_npm_global_packages "$TOOLS_ROOT/npm/lib/node_modules"; then');

    const fn = extractFunction(startSh, "reclaim_npm_global_packages");
    // Scanning stops at the package-root levels: one down, two for @scope packages.
    // Deeper would walk every package's contents on every boot, which is the #89
    // trap. The repair itself must stay recursive, because npm replaces a package
    // by removing its old tree and that needs write inside it.
    expect(fn).toContain('for npm_scope in "$npm_root" "$npm_root"/@*');
    expect(fn).toContain("-mindepth 1 -maxdepth 1");
    // Repair is delegated, so the sandbox and vault exclusions cannot drift apart.
    expect(fn).toContain('reclaim_gateway_files "$npm_entry"');
    expect(fn).not.toContain("chown");
  });

  it("keeps IFS scoped to the read builtin in the repair loop", async () => {
    const fn = extractFunction(await readStartSh(), "reclaim_npm_global_packages");

    // Proven on a root host: with IFS set to newline for the loop body, the
    // space-separated $WRONG_OWNED_UIDS stops splitting and reaches find as ONE
    // argument ("paths must precede expression"), so every repair fails while the
    // detection still reports work to do. IFS must not survive into the loop body.
    expect(fn).toContain("while IFS= read -r npm_entry");
    expect(fn).not.toMatch(/^[ \t]*IFS=(?! read)/m);
  });

  it("expands the wrong-owned predicate unquoted so find sees separate arguments", async () => {
    const startSh = await readStartSh();

    // One shared definition of the uid policy, used unquoted in both places.
    // Quoting it collapses it into a single find argument, the same failure as above.
    expect(startSh).toContain('WRONG_OWNED_UIDS="! -uid 1000 ! -uid +19999"');
    expect(startSh).toContain("$WRONG_OWNED_UIDS -exec chown -h node:node {} +");
    expect(startSh).toContain("-mindepth 1 -maxdepth 1 $WRONG_OWNED_UIDS -print");
    expect(startSh).not.toContain('"$WRONG_OWNED_UIDS"');
  });

  it("owns the tools tree on every boot, not behind the one-time ownership marker", async () => {
    const startSh = await readStartSh();
    const gateStart = startSh.indexOf("if ownership_markers_present; then");
    const gateEnd = startSh.indexOf("\nfi\n", gateStart);
    const toolsRoot = startSh.indexOf('TOOLS_ROOT="$VAULT_STATE_DIR/tools"');
    const npmReclaim = startSh.indexOf('reclaim_npm_global_packages "$TOOLS_ROOT/npm/lib/node_modules"');

    expect(gateStart).toBeGreaterThan(-1);
    expect(gateEnd).toBeGreaterThan(gateStart);

    // The marker proves a deep sweep ran once per PVC, never that the tools tree is
    // writable now. Ownership that moves inside this gate stops repairing drift.
    expect(toolsRoot).toBeGreaterThan(gateEnd);
    expect(npmReclaim).toBeGreaterThan(gateEnd);
  });

  it("reclaims devices and nodes under VAULT_STATE_DIR on every boot without following symlinks", async () => {
    const startSh = await readStartSh();
    const gateStart = startSh.indexOf("if ownership_markers_present; then");
    const gateEnd = startSh.indexOf("\nfi\n", gateStart);
    const blockStart = startSh.indexOf('if is_real_dir "$VAULT_STATE_DIR"; then');
    const blockEnd = startSh.indexOf("\nfi\n", blockStart);

    expect(gateStart).toBeGreaterThan(-1);
    expect(gateEnd).toBeGreaterThan(gateStart);
    expect(blockStart).toBeGreaterThan(gateEnd);
    expect(blockEnd).toBeGreaterThan(blockStart);

    const block = startSh.slice(blockStart, blockEnd);
    expect(block).toContain("for pairing_state_dir in devices nodes; do");
    expect(block).toContain('is_real_dir "$VAULT_STATE_DIR/$pairing_state_dir"');
    expect(block).toContain(
      'reclaim_gateway_files "$VAULT_STATE_DIR/$pairing_state_dir" -xdev \\( -type d -o -links 1 \\)',
    );
    expect(block).toContain('log "WARNING: could not reclaim ownership under $VAULT_STATE_DIR/$pairing_state_dir."');
  });

  it("owns every persistent tool prefix the Dockerfile declares", async () => {
    const [startSh, dockerfile] = await Promise.all([readStartSh(), readFile(dockerfilePath, "utf8")]);
    const chownBlock = toolsChownBlock(startSh);
    const declared = declaredToolPrefixes(dockerfile);

    // Sanity-check the parse before trusting it to gate anything.
    expect(declared).toEqual(
      [
        "bin",
        "cargo",
        "go",
        "npm",
        // Shared package-manager caches, added by #396 so principals stop
        // re-downloading the same tarballs. start.sh already chowns both; this
        // list is the parse sanity-check, and it was the only half that lagged.
        "npm-cache",
        "pip",
        "pip-cache",
        "pipx",
        "pnpm",
        "rustup",
        "uv",
        "yarn",
      ].toSorted(),
    );

    // This is the omission that produced #300: pnpm, pipx and yarn had persistent
    // prefixes in the image but no boot-time chown. A manager added to the
    // Dockerfile without a matching entry here inherits the same unwritable-dir bug.
    const unowned = declared.filter((dir) => !chownBlock.includes(`"$TOOLS_ROOT/${dir}"`));
    expect(unowned).toEqual([]);
  });

  it("owns the same tools root the Dockerfile installs into", async () => {
    const [startSh, dockerfile] = await Promise.all([readStartSh(), readFile(dockerfilePath, "utf8")]);

    // The reclaim hardcodes npm's prefix layout, so it only repairs the real install
    // path while these three agree. Moving PLAYER_ONE_TOOLS or NPM_CONFIG_PREFIX without
    // start.sh would leave it diligently chowning a directory nothing installs into.
    expect(dockerfile).toContain("ENV PLAYER_ONE_TOOLS=/data/state/tools");
    expect(dockerfile).toContain("ENV NPM_CONFIG_PREFIX=${PLAYER_ONE_TOOLS}/npm");
    expect(startSh).toContain('VAULT_STATE_DIR="${PLAYER_ONE_STATE_DIR:-/data/state}"');
    expect(startSh).toContain('TOOLS_ROOT="$VAULT_STATE_DIR/tools"');
  });
});

/**
 * Agents used to run their runtime commands as their own Linux user (the runtime
 * principals, retired in 0.3.206), so a node-owned tool tree blocked every agent
 * install (#300). The player-one-tools group is the narrow grant that fixed it and
 * stays as the tool tree's group; these guard the parts that are easy to get subtly
 * wrong.
 */
describe("shared tool access through the player-one-tools group", () => {
  it("pins the player-one-tools GID in the image", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");

    // The tool tree is on the PVC and stores numeric GIDs. A system-allocated GID
    // could differ after an image change and orphan every installed file.
    expect(dockerfile).toContain("groupadd -g 1900 player-one-tools");
    expect(dockerfile).toContain("usermod --append --groups player-one-tools node");
  });

  it("grants the group write with setgid AND a default ACL, never setgid alone", async () => {
    const startSh = await readStartSh();

    // setgid inherits the GROUP to new content, but the MODE still comes from the
    // creator's umask (022 -> 0755), so the next agent could not write what the
    // first installed. The default ACL is what actually carries group-write down.
    expect(startSh).toContain("chgrp player-one-tools");
    expect(startSh).toContain("chmod 2775");
    expect(startSh).toContain("setfacl -m g:player-one-tools:rwx -d -m g:player-one-tools:rwx");
  });

  it("keeps credential directories out of the shared group", async () => {
    const startSh = await readStartSh();
    const loopStart = startSh.indexOf("for tools_dir in");
    const loopEnd = startSh.indexOf("done", loopStart);

    expect(loopStart).toBeGreaterThan(-1);
    // gws holds Google Workspace credentials and service-credentials is mode 700.
    // Neither is a tool prefix, and both must stay readable by node alone.
    const loop = startSh.slice(loopStart, loopEnd);
    expect(loop).not.toContain("GWS_STATE_DIR");
    expect(loop).not.toContain("SERVICE_CREDENTIALS_DIR");
  });

  it("does NOT give sandboxed agents shared tool access", async () => {
    const sandbox = await readFile(sandboxAgentPath, "utf8");

    // Sandbox agents (uid 20000-20999) are the deliberately isolated ones. Putting
    // them in the shared group would defeat the sandbox: they would be able to
    // replace tools that ordinary agents rely on. They need their own tool prefix
    // instead, which is separate work.
    expect(sandbox).not.toContain("player-one-tools");
  });
});
