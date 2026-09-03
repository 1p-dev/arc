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
 * goes, beside the chunk that reads it. The source stays in `plugin/scripts/`
 * next to `runtime-principal.sh`, which the Dockerfile and the bare-metal
 * deploy both install from there; one home for the pair, one copy for the
 * package.
 *
 * The source sits OUTSIDE this package, so the image's runtime-build stage --
 * which carries `runtime/` and nothing else -- copies it in at the same
 * relative position (`/plugin/scripts`, since the workdir is `/app`). Without
 * that line this step fails inside the image only, which is the deploy-40 /
 * #584 class of defect; it throws rather than skipping so that failure is loud.
 */
export function getSandboxCliAssetPath(root = projectRoot): SandboxCliAssetPath {
  return {
    source: path.resolve(root, "..", "plugin", "scripts", "sandbox-agent.sh"),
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
