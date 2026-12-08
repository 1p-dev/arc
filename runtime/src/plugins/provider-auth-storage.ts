import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { upsertAuthProfileVaultBacked } from "../agents/auth-profiles.js";
import type { SecretInput } from "../config/types.secrets.js";
import {
  buildApiKeyCredential,
  type ApiKeyStorageOptions,
  writeOAuthCredentials,
  type WriteOAuthCredentialsOptions,
} from "./provider-auth-helpers.js";
import { KILOCODE_DEFAULT_MODEL_REF } from "./provider-model-kilocode.js";
import { isManagedAccountsProvider, managedAccountsRefusalMessage } from "./providers.js";

const resolveAuthAgentDir = (agentDir?: string) => agentDir ?? resolvePlayerOneCodingAgentDir();

export { KILOCODE_DEFAULT_MODEL_REF };
export { buildApiKeyCredential, type ApiKeyStorageOptions, writeOAuthCredentials, type WriteOAuthCredentialsOptions };

/**
 * These setters are the operator's own setup (the command line's onboarding and its setup flows): a key they add is
 * their yes for the uses it switches on (account-yes.ts). A plugin's own add through the SDK passes none.
 */
const OPERATOR_SETUP = { via: "add" } as const;

/**
 * A custom endpoint's key, as its connection's account (`<id>:default`): a
 * provider's key is its connection's and never the config's, where
 * `models.providers.<id>.apiKey` is retired (plan one-provider-connection,
 * phase 7).
 */
export async function setCustomEndpointApiKey(
  providerId: string,
  key: SecretInput,
  agentDir?: string,
  options?: ApiKeyStorageOptions,
) {
  // A custom endpoint never takes the id of a provider whose accounts only its own service makes (review P2 of #1032).
  if (isManagedAccountsProvider({ provider: providerId })) {
    throw new Error(managedAccountsRefusalMessage(providerId));
  }
  await upsertAuthProfileVaultBacked({
    profileId: `${providerId}:default`,
    credential: buildApiKeyCredential(providerId, key, undefined, options), // secret-scan-ok: variable, not a literal
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setAnthropicApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "anthropic:default",
    credential: buildApiKeyCredential("anthropic", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setOpenaiApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "openai:default",
    credential: buildApiKeyCredential("openai", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setGeminiApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "google:default",
    credential: buildApiKeyCredential("google", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setMinimaxApiKey(
  key: SecretInput,
  agentDir?: string,
  profileId: string = "minimax:default",
  options?: ApiKeyStorageOptions,
) {
  const provider = profileId.split(":")[0] ?? "minimax";
  await upsertAuthProfileVaultBacked({
    profileId,
    credential: buildApiKeyCredential(provider, key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setMoonshotApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "moonshot:default",
    credential: buildApiKeyCredential("moonshot", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setKimiCodingApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "kimi:default",
    credential: buildApiKeyCredential("kimi", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setVolcengineApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "volcengine:default",
    credential: buildApiKeyCredential("volcengine", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setByteplusApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "byteplus:default",
    credential: buildApiKeyCredential("byteplus", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setSyntheticApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "synthetic:default",
    credential: buildApiKeyCredential("synthetic", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setVeniceApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "venice:default",
    credential: buildApiKeyCredential("venice", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setZaiApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "zai:default",
    credential: buildApiKeyCredential("zai", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setXiaomiApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "xiaomi:default",
    credential: buildApiKeyCredential("xiaomi", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setOpenrouterApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  const safeKey = typeof key === "string" && key === "undefined" ? "" : key;
  await upsertAuthProfileVaultBacked({
    profileId: "openrouter:default",
    credential: buildApiKeyCredential("openrouter", safeKey, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setCloudflareAiGatewayConfig(
  accountId: string,
  gatewayId: string,
  apiKey: SecretInput,
  agentDir?: string,
  options?: ApiKeyStorageOptions,
) {
  const normalizedAccountId = accountId.trim();
  const normalizedGatewayId = gatewayId.trim();
  await upsertAuthProfileVaultBacked({
    profileId: "cloudflare-ai-gateway:default",
    credential: buildApiKeyCredential(
      "cloudflare-ai-gateway",
      apiKey,
      {
        accountId: normalizedAccountId,
        gatewayId: normalizedGatewayId,
      },
      options,
    ),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setLitellmApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "litellm:default",
    credential: buildApiKeyCredential("litellm", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setVercelAiGatewayApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "vercel-ai-gateway:default",
    credential: buildApiKeyCredential("vercel-ai-gateway", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setOpencodeZenApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await setSharedOpencodeApiKey(key, agentDir, options);
}

export async function setOpencodeGoApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await setSharedOpencodeApiKey(key, agentDir, options);
}

async function setSharedOpencodeApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  for (const provider of ["opencode", "opencode-go"] as const) {
    await upsertAuthProfileVaultBacked({
      profileId: `${provider}:default`,
      credential: buildApiKeyCredential(provider, key, undefined, options),
      agentDir: resolveAuthAgentDir(agentDir),
      yes: OPERATOR_SETUP,
    });
  }
}

export async function setTogetherApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "together:default",
    credential: buildApiKeyCredential("together", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setHuggingfaceApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "huggingface:default",
    credential: buildApiKeyCredential("huggingface", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setQianfanApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "qianfan:default",
    credential: buildApiKeyCredential("qianfan", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setModelStudioApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "modelstudio:default",
    credential: buildApiKeyCredential("modelstudio", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setXaiApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "xai:default",
    credential: buildApiKeyCredential("xai", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setMistralApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "mistral:default",
    credential: buildApiKeyCredential("mistral", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}

export async function setKilocodeApiKey(key: SecretInput, agentDir?: string, options?: ApiKeyStorageOptions) {
  await upsertAuthProfileVaultBacked({
    profileId: "kilocode:default",
    credential: buildApiKeyCredential("kilocode", key, undefined, options),
    agentDir: resolveAuthAgentDir(agentDir),
    yes: OPERATOR_SETUP,
  });
}
