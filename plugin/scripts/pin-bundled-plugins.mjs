/**
 * pin-bundled-plugins.mjs -- enforce that image-bundled plugins always win.
 *
 * Root cause of GFrenk (issue #76): a failed upgrade left an OLD copy of a
 * first-party plugin on the PVC plus a reference to it, and the gateway loaded
 * that instead of the current image copy. OpenClaw resolves duplicate plugin ids
 * by ORIGIN precedence -- config > workspace > global > bundled (see openclaw
 * src/plugins/manifest-registry.ts PLUGIN_ORIGIN_RANK). So a stale copy that is
 * auto-discovered under an extensions root (global origin) can OVERRIDE the
 * /app copy baked into the image. The pod is on the latest image, yet runs last month's plugin:
 * site.settings.set silently strips colour fields and newer RPC methods return
 * "unknown method".
 *
 * The image OWNS these ids; there must never be a non-/app copy of them.
 *
 * Extracted from docker-setup.mjs so it can be unit-tested in isolation (the
 * setup script itself is CRLF and run only by node at boot, never imported).
 */

import * as fs from "fs";
import * as path from "path";

/**
 * The manifest filename pair, in preference order. Owned by the canon
 * (runtime/src/canon/plugin-manifest-filename.ts) and copied here because this
 * script runs at container boot, before any TypeScript exists; the canon's own
 * test pins this copy by source. Easy-authored extensions carry
 * "easy.plugin.json", the ones inherited from the upstream fork keep
 * "openclaw.plugin.json", and BOTH have to be read here: an id whose manifest
 * this cannot find drops out of the bundled-wins map silently, which is issue
 * #76's shape all over again.
 */
const PLUGIN_MANIFEST_FILENAMES = ["easy.plugin.json", "openclaw.plugin.json"];

export function readManifestId(dir) {
  for (const filename of PLUGIN_MANIFEST_FILENAMES) {
    try {
      const raw = fs.readFileSync(path.join(dir, filename), "utf-8");
      const id = JSON.parse(raw)?.id;
      if (typeof id === "string" && id) return id;
    } catch {
      // Absent or unreadable under this spelling; try the next.
    }
  }
  return null;
}

/**
 * Enforce the bundled-wins invariant on the persisted config and disk. Runs on
 * every boot (fast path included), so any tenant with failed-upgrade history
 * self-heals on its next restart. Scoped strictly to the ids the image actually
 * ships; operator-installed plugins are never touched. Idempotent.
 *
 * @param {object}   opts
 * @param {string[]} opts.bundledRoots    candidate /app/<id> plugin roots
 * @param {string[]} opts.discoveryRoots  extension auto-discovery roots to scrub
 */
export function pinBundledPlugins({ bundledRoots, discoveryRoots }) {
  // Map bundled id -> canonical path, but only for ids actually present in the
  // image. Robust to which plugins a given build ships.
  const bundled = new Map();
  for (const root of bundledRoots) {
    const id = readManifestId(root);
    if (id) bundled.set(id, root);
  }
  if (bundled.size === 0) return;
  // Quarantine stale on-disk copies under the auto-discovery roots so a
  //    global/workspace-origin copy cannot shadow the bundled one even without a
  //    config reference. This step is only ever reached on a CONTAINER topology
  //    (bundled.size > 0 means /app/<id> exists); there the discovery roots are
  //    container paths (e.g. /data/state/extensions), never a bare-metal host's
  //    ~/.openclaw/extensions where these ids legitimately live -- bare-metal has
  //    no /app, so the early return above protects it. We still verify each dir
  //    actually contains a MATCHING plugin manifest, skip symlinks (a link to the
  //    canonical /app copy is fine), and MOVE rather than delete, so a
  //    misdiagnosis is always recoverable.
  for (const root of discoveryRoots) {
    for (const id of bundled.keys()) {
      const dir = path.join(root, id);
      let stat;
      try {
        stat = fs.lstatSync(dir);
      } catch {
        continue; // does not exist
      }
      if (stat.isSymbolicLink()) continue; // a symlink (e.g. -> /app/<id>) is fine
      if (readManifestId(dir) !== id) continue; // not actually this plugin; leave it
      const legacy = `${dir}.legacy`;
      const dest = fs.existsSync(legacy) ? `${legacy}.${process.pid}` : legacy;
      try {
        fs.renameSync(dir, dest);
        console.log(`[pin] quarantined stale ${id} copy: ${dir} -> ${dest}`);
      } catch (err) {
        console.log(`[pin] could not quarantine stale ${id} copy ${dir}: ${err}`);
      }
    }
  }

  // Drift visibility: surface the build the image will actually load, so a
  //    `[plugin] build:` line that disagrees is immediately diagnosable.
  for (const [id, root] of bundled) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(root, "build-info.json"), "utf-8"));
      console.log(`[pin] bundled ${id} -> ${info.commit ?? "?"} @ ${info.builtAt ?? "?"} (authoritative)`);
    } catch {
      // build-info.json is optional (dev builds); skip silently.
    }
  }
}
