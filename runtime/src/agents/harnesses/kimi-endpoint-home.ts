import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HARNESS_ENDPOINT_KEY_ENV, KIMI_HARNESS } from "../../canon/harnesses/index.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import { harnessEndpointHome, installEndpointHome, providerFolder } from "./endpoint-home.js";
import { qualifiedEndpointModels } from "./endpoint-models.js";

/**
 * Kimi Code's own settings when its session goes through Arc's endpoint: a Kimi home of Arc's (`KIMI_CODE_HOME`, where
 * Kimi keeps its `config.toml` and its sessions), whose config names one provider, Arc's OpenAI surface, and the
 * models the endpoint serves from the session model's provider, by their qualified ids, the session's model as the
 * default. Kimi reads credentials only from its config's provider table, and `api_key_env` names the variable it
 * reads the session's key from on each request, so no key is in the file.
 *
 * Kimi's subagents run on the caller's model when no `[secondary_model]` pool is set, so the one default covers them,
 * and it lists no models of its own for a provider of type `openai`: nothing it names is outside this list.
 *
 * One home per provider (`<state>/kimi/arc-endpoint/<provider>`): sessions that start together write the config at
 * once, and sessions on two providers' models would otherwise read each other's list. Sessions on one provider share a
 * home and differ only in the default model, which Arc's model control sets for each, as Codex's do. A session whose
 * model moves to another provider starts afresh in that provider's home.
 */

const PROVIDER_ID = KIMI_HARNESS.endpoint.settingsProvider;

/** Kimi refuses a model with no context size; one the endpoint states none for is given this conservative one. */
const FALLBACK_CONTEXT_WINDOW = 131_072;

export function kimiEndpointHome(provider: string | undefined, stateDir?: string): string {
  return harnessEndpointHome("kimi", stateDir, providerFolder(provider));
}

/** JSON's string form is a valid TOML basic string. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function renderKimiEndpointConfig(baseUrl: string, models: HarnessEndpointModels | undefined): string {
  const { main, served } = qualifiedEndpointModels(models);
  const lines = [
    "# Written by Arc for Kimi Code sessions it routes through its own model endpoint, before each start.",
    "# Edits here are replaced. The key is not here: Kimi reads it from the variable api_key_env names.",
    ...(main ? [`default_model = ${tomlString(main)}`] : []),
    "",
    `[providers.${PROVIDER_ID}]`,
    `type = "openai"`,
    `base_url = ${tomlString(baseUrl)}`,
    `api_key_env = ${tomlString(HARNESS_ENDPOINT_KEY_ENV)}`,
  ];
  for (const model of served) {
    lines.push(
      "",
      `[models.${tomlString(model.ref)}]`,
      `provider = ${tomlString(PROVIDER_ID)}`,
      `model = ${tomlString(model.ref)}`,
      `max_context_size = ${model.contextWindow ?? FALLBACK_CONTEXT_WINDOW}`,
      ...(model.maxTokens ? [`max_output_size = ${model.maxTokens}`] : []),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Write the config; answers the Kimi home to start Kimi with. Throws when it cannot be written. */
export async function installKimiEndpointHome(params: {
  baseUrl: string;
  models?: HarnessEndpointModels;
  stateDir?: string;
}): Promise<string> {
  return await installEndpointHome({
    harness: "kimi",
    part: providerFolder(params.models?.provider),
    files: { "config.toml": renderKimiEndpointConfig(params.baseUrl, params.models) },
    ...(params.stateDir ? { stateDir: params.stateDir } : {}),
  });
}

/**
 * The providers an older build named in Kimi's own config, the one in the gateway user's home
 * (`~/.kimi-code/config.toml`), which it rewrote whole before every Kimi start with a 24-hour key of Arc's:
 * `player-one-proxy`, and before the rename `easy-proxy` (the canon's legacy provider ids, pinned by this file's test).
 */
export const OLD_KIMI_PROXY_PROVIDERS: readonly string[] = ["player-one-proxy", "easy-proxy"];

/**
 * Remove that file when it is all Arc's old proxy config: Arc no longer writes it and its key lapsed within a day, so a
 * Kimi session on its own login would read a provider that refuses every call. A file naming any other provider (Kimi's
 * own sign-in adds one) is left alone, as is a link. Answers whether it was removed. Compatibility with the file builds
 * before 4.0.38 wrote; it can go once no instance has one left.
 */
export async function retireOldKimiProxyConfig(homeDir: string = os.homedir()): Promise<boolean> {
  const file = path.join(homeDir, KIMI_HARNESS.home, "config.toml");
  try {
    if (!(await fs.lstat(file)).isFile()) {
      return false;
    }
    const text = await fs.readFile(file, "utf8");
    const providers = [...text.matchAll(/^\s*\[providers\.("?)([^"\]]+)\1\]\s*$/gmu)].map((match) => match[2]);
    if (providers.length === 0 || !providers.every((name) => OLD_KIMI_PROXY_PROVIDERS.includes(name ?? ""))) {
      return false;
    }
    await fs.rm(file);
    return true;
  } catch {
    // No such file, or one that cannot be read: nothing of Arc's to take away.
    return false;
  }
}
