#!/usr/bin/env node
/**
 * Generates src/agents/bootstrap-templates/BOOTSTRAP.md from the single canonical
 * onboarding playbook at <repo>/ops/deploy/templates/BOOTSTRAP.md.
 *
 * Why this exists: BOOTSTRAP.md is the lead agent's first-run playbook. The
 * operator edits ONE copy (ops/deploy/templates/BOOTSTRAP.md); docker-setup.mjs
 * seeds it into the workspace on the container (first-run only). The gateway's
 * own workspace bootstrap (ensureAgentWorkspace -> loadTemplate) needs a
 * BOOTSTRAP template in its packaged bootstrap-templates dir for bare-metal
 * fresh installs, so we COPY the canonical one here at build time instead of
 * keeping a second, drift-prone committed file. The generated copy is gitignored.
 *
 * Resilient by design: if the canonical source is not reachable (e.g. the Docker
 * runtime build stage, which compiles with only runtime/ in context and no
 * ops/deploy/), this is a no-op + warning. That is safe: on the container,
 * docker-setup seeds BOOTSTRAP.md directly from /app/deploy/templates, so the
 * gateway never needs its packaged copy there. ensureAgentWorkspace also skips
 * (does not throw) when the template is absent.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimePackageRoot = path.resolve(here, "..");
const repoRoot = path.resolve(runtimePackageRoot, "..");
const SRC = path.join(repoRoot, "ops", "deploy", "templates", "BOOTSTRAP.md");
const DEST = path.join(runtimePackageRoot, "src", "agents", "bootstrap-templates", "BOOTSTRAP.md");

/** Copy the canonical BOOTSTRAP.md into the gateway template dir. Returns true
 *  when it copied, false when the source was missing (no-op). Never throws on a
 *  missing source. */
export function syncBootstrapTemplate({ quiet = false } = {}) {
  if (!existsSync(SRC)) {
    if (!quiet) {
      console.warn(
        `[sync-bootstrap-template] canonical source not found at ${SRC}; ` +
          `skipping (the container seeds BOOTSTRAP.md from ops/deploy/templates via docker-setup).`,
      );
    }
    return false;
  }
  mkdirSync(path.dirname(DEST), { recursive: true });
  copyFileSync(SRC, DEST);
  if (!quiet) {
    console.log(
      "[sync-bootstrap-template] generated src/agents/bootstrap-templates/BOOTSTRAP.md from ops/deploy/templates/BOOTSTRAP.md",
    );
  }
  return true;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  syncBootstrapTemplate();
}
