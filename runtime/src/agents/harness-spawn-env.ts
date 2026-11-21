import { harnessDefinitionOf } from "../canon/harnesses/index.js";

/**
 * Return non-secret harness compatibility flags only: the definition's `spawnEnv`
 * (Gemini CLI's `GEMINI_CLI_TRUST_WORKSPACE`). Credentials enter an ACP
 * process through an approved player-one-vault binding and are represented there by a
 * harmless marker. Raw provider values must never be reconstructed in this layer.
 */
export async function resolveHarnessSpawnEnv(harness: string): Promise<Record<string, string>> {
  return { ...harnessDefinitionOf(harness)?.spawnEnv };
}
