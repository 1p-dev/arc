import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Every plugin-SDK seam the container pre-flight imports.
 *
 * `ops/deploy/docker-setup.mjs` runs before the runtime and resolves these
 * the way the image does: the script sits at `/app/deploy`, inside the `player-one`
 * package, so Node answers the bare specifier by SELF-REFERENCE through
 * `/app/package.json`'s `exports` map, which points at the built dist. A source
 * checkout has neither that layout nor the dist, so a test that spawns the
 * script builds the shim below instead. Keep this list in step with the script's imports -- a seam
 * missing here fails the spawn with a resolution error rather than anything
 * that names the real cause.
 */
const PREFLIGHT_SEAMS = ["player-one-filesystem-migrations", "state-paths"] as const;

/**
 * Lay out a throwaway directory the pre-flight can be spawned from: a copy of
 * the script and its sibling, plus a `node_modules/player-one` package whose exports
 * re-export the runtime's TypeScript source. Run the result under `tsx`.
 *
 * Returns the directory; the script itself is `<dir>/docker-setup.mjs`.
 */
export function createDockerSetupShim(root: string): string {
  const scriptDir = path.join(root, "shim");
  const shimPkg = path.join(scriptDir, "node_modules", "player-one");
  fs.mkdirSync(path.join(shimPkg, "plugin-sdk"), { recursive: true });
  fs.writeFileSync(
    path.join(shimPkg, "package.json"),
    JSON.stringify({
      name: "player-one",
      type: "module",
      exports: Object.fromEntries(
        PREFLIGHT_SEAMS.map((seam) => [`./plugin-sdk/${seam}`, `./plugin-sdk/${seam}.mjs`]),
      ),
    }),
    "utf8",
  );
  for (const seam of PREFLIGHT_SEAMS) {
    const source = path.join(repoRoot, "runtime", "src", "plugin-sdk", `${seam}.ts`);
    fs.writeFileSync(
      path.join(shimPkg, "plugin-sdk", `${seam}.mjs`),
      `export * from ${JSON.stringify(String(new URL(`file://${source}`)))};\n`,
      "utf8",
    );
  }
  // The script must sit inside the shim's node_modules scope to resolve it.
  for (const file of ["docker-setup.mjs", "pin-bundled-plugins.mjs"]) {
    fs.copyFileSync(path.join(repoRoot, "ops", "deploy", file), path.join(scriptDir, file));
  }
  return scriptDir;
}

/** The `tsx` binary the shimmed script has to be run under. */
export function dockerSetupTsxBin(): string {
  return path.join(repoRoot, "runtime", "node_modules", ".bin", "tsx");
}
