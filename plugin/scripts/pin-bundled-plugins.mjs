/**
 * pin-bundled-plugins.mjs -- enforce that image-bundled plugins always win.
 *
 * Root cause of GFrenk (issue #76): a failed upgrade left an OLD copy of a
 * first-party plugin on the PVC plus a reference to it, and the gateway loaded
 * that instead of the current image copy. OpenClaw resolves duplicate plugin ids
 * by ORIGIN precedence -- config > workspace > global > bundled (see openclaw
 * src/plugins/manifest-registry.ts PLUGIN_ORIGIN_RANK). So a stale copy that is
 * referenced from plugins.load.paths (config origin) or auto-discovered under an
 * extensions root (global origin) OVERRIDES the /app copy baked into the image
 * (bundled origin). The pod is on the latest image, yet runs last month's plugin:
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

export function readManifestId(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, "openclaw.plugin.json"), "utf-8");
    const id = JSON.parse(raw)?.id;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * Enforce the bundled-wins invariant on the persisted config and disk. Runs on
 * every boot (fast path included), so any tenant with failed-upgrade history
 * self-heals on its next restart. Scoped strictly to the ids the image actually
 * ships; operator-installed plugins are never touched. Idempotent.
 *
 * @param {object}   opts
 * @param {string}   opts.configFile      resolved openclaw.json path
 * @param {string[]} opts.bundledRoots    candidate /app/<id> plugin roots
 * @param {string[]} opts.discoveryRoots  extension auto-discovery roots to scrub
 */
export function pinBundledPlugins({ configFile, bundledRoots, discoveryRoots }) {
  if (!fs.existsSync(configFile)) return;

  // Map bundled id -> canonical path, but only for ids actually present in the
  // image. Robust to which plugins a given build ships.
  const bundled = new Map();
  for (const root of bundledRoots) {
    const id = readManifestId(root);
    if (id) bundled.set(id, root);
  }
  if (bundled.size === 0) return;
  const canonicalPaths = new Set(bundled.values());

  const config = JSON.parse(fs.readFileSync(configFile, "utf-8"));
  let changed = false;

  // 1. Strip load.paths entries that shadow a bundled id from a non-canonical
  //    path, ensure each canonical path is present, and de-dupe.
  if (Array.isArray(config.plugins?.load?.paths)) {
    const kept = [];
    for (const entry of config.plugins.load.paths) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (!trimmed) continue;
      if (!canonicalPaths.has(trimmed)) {
        const id = readManifestId(trimmed);
        if (id && bundled.has(id)) {
          console.log(`[pin] dropped stale ${id} load path (shadows bundled): ${trimmed}`);
          changed = true;
          continue;
        }
      }
      kept.push(trimmed);
    }
    for (const root of bundled.values()) {
      if (!kept.includes(root)) {
        kept.push(root);
        changed = true;
      }
    }
    const seen = new Set();
    const deduped = [];
    for (const p of kept) {
      if (seen.has(p)) {
        changed = true;
        continue;
      }
      seen.add(p);
      deduped.push(p);
    }
    config.plugins.load.paths = deduped;
  }

  // 2. Drop CLI install records for bundled ids (failed-upgrade leftovers that
  //    would otherwise re-pin an old copy via `openclaw plugins update`).
  if (config.plugins?.installs && typeof config.plugins.installs === "object") {
    for (const id of bundled.keys()) {
      if (config.plugins.installs[id] !== undefined) {
        delete config.plugins.installs[id];
        console.log(`[pin] dropped install record for bundled plugin: ${id}`);
        changed = true;
      }
    }
  }

  if (changed) {
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
    console.log("[pin] bundled plugin paths pinned to image (image is authoritative)");
  }

  // 3. Quarantine stale on-disk copies under the auto-discovery roots so a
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

  // 4. Drift visibility: surface the build the image will actually load, so a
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
