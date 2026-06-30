import * as nodePath from "path";
import type { PackSourceHandle, AgentSpec } from "./agent-spec.js";

/**
 * Normalise a spec's pack source: prefer the explicit `source` union, else fall
 * back to the legacy `sourceTemplateId` (= a bundled catalogue pack). Returns
 * undefined for a manual/no-pack spec.
 */
export function specPackSource(spec: AgentSpec): PackSourceHandle | undefined {
  if (spec.source) return spec.source;
  if (spec.sourceTemplateId) return { kind: "bundled", id: spec.sourceTemplateId };
  return undefined;
}

/**
 * The marketplace narrow waist: turn a `PackSourceHandle` into an absolute local
 * `skills/` directory the installer (`applyPackToAgent`) consumes -- or undefined
 * when there is no pack to install. Creation never needs to know which kind fired.
 *
 *   - bundled:     <bundledTemplatesDir>/packs/<id>/skills  (catalogue packs)
 *   - synthesised: <dir>/skills                             (synthesised pack ROOT)
 *   - remote:      deferred (RemotePackSource) -- not built; returns undefined
 *   - manual:      no pack -> undefined
 *
 * Security note: when remote/synthesised sources go live (build steps 6+), the
 * scan_skill.py + router-coverage gate runs HERE, before the dir is returned, so
 * untrusted bytes never reach a workspace unscanned and `applyPackToAgent` stays
 * simple. Bundled packs are trusted (shipped in the image).
 */
export async function materialisePack(
  handle: PackSourceHandle | undefined,
  logger?: { warn: (m: string) => void },
): Promise<string | undefined> {
  if (!handle) return undefined;
  switch (handle.kind) {
    case "bundled": {
      // Resolve via the SAME resolver the template registry uses (env override
      // + dist-aware import.meta path). A naive `import.meta.url + "../.."`
      // resolves OUTSIDE the flattened dist bundle, so the install silently
      // finds no bodies -- bundledTemplatesDir() is the calibrated path.
      const { bundledTemplatesDir } = await import("../template-registry.js");
      return nodePath.join(bundledTemplatesDir(), "packs", handle.id, "skills");
    }
    case "synthesised":
      return nodePath.join(handle.dir, "skills");
    case "remote":
      logger?.warn(`[pack-source] remote pack source not implemented yet: ${handle.url}`);
      return undefined;
    case "manual":
      return undefined;
  }
}
