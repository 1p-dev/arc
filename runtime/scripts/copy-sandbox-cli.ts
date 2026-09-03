import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type SandboxCliAssetPath = {
  source: string;
  destination: string;
};

/**
 * The sandbox provisioning CLI, copied into `dist/` so the runtime ships it.
 *
 * `/usr/local/bin/sandbox-agent` is the only way a sandboxed agent is created,
 * and `agents/sandbox/cli-install.ts` reconciles the host copy against the one
 * this build ships. Containers get theirs baked by the Dockerfile; bare-metal
 * hosts have nothing but that reconcile, and it can only work if the shipped
 * copy is actually in the package. It was not: the plugin bundle used to carry
 * the script, the plugin was retired, and the reconcile has been answering
 * "unavailable" -- silently -- on every bare-metal boot since (#669 follow-up;
 * mai's copy was three months stale and nothing said so).
 *
 * `dist/` is what `files` ships and what the image copies, so that is where it
 * goes, beside the chunk that reads it. The source lives in `scripts/` next to
 * `runtime-principal.sh`, which the Dockerfile and the bare-metal deploy both
 * install from there; one home for the pair, one copy for the package.
 *
 * The source used to sit OUTSIDE this package, in the retired plugin package,
 * which forced the image's runtime-build stage -- carrying `runtime/` and
 * nothing else -- to copy it in at the same relative position. Forgetting that
 * line failed inside the image only, the deploy-40 / #584 class of defect. It
 * is package-internal now, so `COPY runtime/ ./` supplies it and the hazard is
 * gone. The read still throws rather than skipping, so a miss stays loud.
 */
export function getSandboxCliAssetPath(root = projectRoot): SandboxCliAssetPath {
  return {
    source: path.join(root, "scripts", "sandbox-agent.sh"),
    destination: path.join(root, "dist", "sandbox-agent.sh"),
  };
}

export async function copySandboxCli({ source, destination }: SandboxCliAssetPath): Promise<void> {
  const script = await fs.readFile(source, "utf8");
  if (!script.startsWith("#!")) {
    throw new Error(`Sandbox CLI asset is not a script: ${source}`);
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination);
  await fs.chmod(destination, 0o755);
}

async function main(): Promise<void> {
  await copySandboxCli(getSandboxCliAssetPath());
  console.log("[copy-sandbox-cli] Copied the sandbox provisioning CLI into dist/.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(String(error));
    process.exit(1);
  });
}
