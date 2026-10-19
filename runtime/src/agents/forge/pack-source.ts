import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as nodePath from "path";
import { playerOneConfigHomePath } from "../../canon/paths.js";
import {
  PYTHON_ISOLATED_FLAG,
  reportSystemPythonUnavailable,
  resolveSystemPython3,
} from "../../infra/system-python.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { AgentSpec, PackSourceHandle } from "./agent-spec.js";

/**
 * Raised when an UNTRUSTED pack (synthesised today, remote later) fails the
 * verify gate. Createflow treats it as an EXPECTED failure -- it refuses the
 * forge cleanly (no orphan agent) rather than throwing as an internal error.
 */
export class PackVerifyError extends Error {
  readonly detail: unknown;
  constructor(message: string, detail?: unknown) {
    super(message);
    this.name = "PackVerifyError";
    this.detail = detail;
  }
}

/**
 * Resolve the platform's security scanner (`scan_skill.py`). HOME-relative on
 * purpose: skill-data is synced to `~/.1p/skill-data` regardless of the
 * state dir (which differs on k8s) -- the same exception workspaces use.
 */
function resolveScanSkillScript(): string {
  return playerOneConfigHomePath("skill-data", "skill-marketplace", "scripts", "scan_skill.py");
}

/**
 * The scanner runs as the gateway. It takes a fixed system python3, never one
 * from PATH (whose first entries are the group-writable tools tree), and `-I`
 * so a sitecustomize an agent principal drops on the image's PYTHONPATH cannot
 * run inside it (#14 review). scan_skill.py imports only the standard library.
 */
export function buildSkillScanCommand(
  script: string,
  skillsDir: string,
): { command: string; args: string[] } | undefined {
  const command = resolveSystemPython3();
  return command ? { command, args: [PYTHON_ISOLATED_FLAG, script, skillsDir] } : undefined;
}

/**
 * Security verify gate for UNTRUSTED pack skills. Runs `scan_skill.py` over the
 * skills dir. **FAIL-CLOSED**: a critical finding, a missing scanner, a missing
 * `python3`, or an empty pack all throw `PackVerifyError` -- untrusted bytes
 * never reach a workspace unscanned. Warnings pass but are logged. Bundled packs
 * are trusted (shipped in the image) and never call this.
 *
 * Exit codes (scan_skill.py): 0 clean, 1 info, 2 warning, 3 critical.
 */
async function verifyUntrustedSkills(
  skillsDir: string,
  logger?: { warn: (m: string) => void; info?: (m: string) => void },
): Promise<void> {
  let skillSlugs: string[] = [];
  try {
    skillSlugs = (await fs.readdir(skillsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    throw new PackVerifyError(`synthesised pack has no skills/ directory at ${skillsDir}`);
  }
  if (skillSlugs.length === 0) {
    throw new PackVerifyError(`synthesised pack ships no skills in ${skillsDir}`);
  }

  const script = resolveScanSkillScript();
  try {
    await fs.access(script);
  } catch {
    throw new PackVerifyError(`security scanner not found at ${script}; refusing to install unscanned skills`);
  }

  const report = await new Promise<{ code: number | null; parsed: any; err: string }>((resolve, reject) => {
    let out = "";
    let err = "";
    let child;
    const scan = buildSkillScanCommand(script, skillsDir);
    if (!scan) {
      reject(
        new PackVerifyError(
          `${reportSystemPythonUnavailable("forge skill scanner", "install python3 there")}; refusing to install unscanned skills`,
        ),
      );
      return;
    }
    try {
      child = spawn(scan.command, scan.args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      reject(new PackVerifyError(`could not launch python3 security scanner: ${textFromUnknown(e)}`));
      return;
    }
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", (e) => reject(new PackVerifyError(`python3 unavailable for security scan: ${e}`)));
    child.on("close", (code) => {
      let parsed: any = null;
      try {
        parsed = JSON.parse(out);
      } catch {
        /* non-JSON -> treated as scan failure below */
      }
      resolve({ code, parsed, err });
    });
  });

  const summary = report.parsed?.summary ?? {};
  const critical = Number(summary.critical ?? 0);
  if (report.code === 3 || critical > 0) {
    const criticalFindings = Array.isArray(report.parsed?.findings)
      ? report.parsed.findings.filter((f: any) => f?.severity === "critical")
      : report.parsed;
    throw new PackVerifyError(
      `security scan found ${critical || "critical"} issue(s) in the synthesised pack; refusing to install`,
      criticalFindings,
    );
  }
  // 0/1/2 are the only "scan ran and judged" exits; anything else (crash, no
  // JSON) is a scanner failure -> fail closed rather than install unscanned.
  if (report.code !== 0 && report.code !== 1 && report.code !== 2) {
    throw new PackVerifyError(
      `security scanner exited ${report.code}${report.err ? `: ${report.err.slice(0, 200)}` : ""}`,
    );
  }
  const warnings = Number(summary.warning ?? 0);
  if (warnings > 0) {
    logger?.warn(`[pack-source] synthesised pack passed with ${warnings} warning(s) -- review recommended`);
  }
  logger?.info?.(`[pack-source] synthesised pack cleared the security scan (${skillSlugs.length} skill(s))`);
}

/**
 * Normalise a spec's pack source: prefer the explicit `source` union, else fall
 * back to the legacy `sourceTemplateId` (= a bundled catalogue pack). Returns
 * undefined for a manual/no-pack spec.
 */
export function specPackSource(spec: AgentSpec): PackSourceHandle | undefined {
  if (spec.source) {
    return spec.source;
  }
  if (spec.sourceTemplateId) {
    return { kind: "bundled", id: spec.sourceTemplateId };
  }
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
  if (!handle) {
    return undefined;
  }
  switch (handle.kind) {
    case "bundled": {
      // Resolve via the SAME resolver the template registry uses (env override
      // + dist-aware import.meta path). A naive `import.meta.url + "../.."`
      // resolves OUTSIDE the flattened dist bundle, so the install silently
      // finds no bodies -- bundledTemplatesDir() is the calibrated path.
      const { bundledTemplatesDir } = await import("../template-registry.js");
      return nodePath.join(bundledTemplatesDir(), "packs", handle.id, "skills");
    }
    case "synthesised": {
      // UNTRUSTED bytes: scan before they can reach a workspace (fail-closed).
      const skillsDir = nodePath.join(handle.dir, "skills");
      await verifyUntrustedSkills(skillsDir, logger);
      return skillsDir;
    }
    case "remote":
      logger?.warn(`[pack-source] remote pack source not implemented yet: ${handle.url}`);
      return undefined;
    case "manual":
      return undefined;
  }
}
