import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { pathExists } from "../utils.js";

const TEMPLATE_DIR_NAME = "bootstrap-templates";

// Resolved relative to this module. In the source/dev tree this file lives at
// src/agents/, so the sibling is src/agents/bootstrap-templates; in the bundled
// dist tree, scripts/copy-bootstrap-templates.ts stages the templates to
// dist/bootstrap-templates, the sibling of the bundled chunk.
const SIBLING_TEMPLATE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  TEMPLATE_DIR_NAME,
);

let cachedTemplateDir: string | undefined;
let resolvingTemplateDir: Promise<string> | undefined;

export async function resolveWorkspaceTemplateDir(opts?: {
  cwd?: string;
  argv1?: string;
  moduleUrl?: string;
}): Promise<string> {
  if (cachedTemplateDir) {
    return cachedTemplateDir;
  }
  if (resolvingTemplateDir) {
    return resolvingTemplateDir;
  }

  resolvingTemplateDir = (async () => {
    const moduleUrl = opts?.moduleUrl ?? import.meta.url;
    const argv1 = opts?.argv1 ?? process.argv[1];
    const cwd = opts?.cwd ?? process.cwd();

    const packageRoot = await resolveOpenClawPackageRoot({ moduleUrl, argv1, cwd });
    const candidates = [
      SIBLING_TEMPLATE_DIR,
      packageRoot ? path.join(packageRoot, "dist", TEMPLATE_DIR_NAME) : null,
      packageRoot ? path.join(packageRoot, "src", "agents", TEMPLATE_DIR_NAME) : null,
      cwd ? path.resolve(cwd, "dist", TEMPLATE_DIR_NAME) : null,
      cwd ? path.resolve(cwd, "src", "agents", TEMPLATE_DIR_NAME) : null,
    ].filter(Boolean) as string[];

    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        cachedTemplateDir = candidate;
        return candidate;
      }
    }

    cachedTemplateDir = candidates[0] ?? SIBLING_TEMPLATE_DIR;
    return cachedTemplateDir;
  })();

  try {
    return await resolvingTemplateDir;
  } finally {
    resolvingTemplateDir = undefined;
  }
}

export function resetWorkspaceTemplateDirCache() {
  cachedTemplateDir = undefined;
  resolvingTemplateDir = undefined;
}
