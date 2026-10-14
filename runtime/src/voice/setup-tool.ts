/**
 * `voice_setup`, and the credential LINK path underneath it.
 *
 * `linkVoiceCredentialRef` is the only way a voice credential is written: it
 * takes a permanent native VaultRef from a direct browser capture, proves the
 * item is an active, non-expiring, right-provider one, grants `voice:<provider>`
 * use on it, validates the material against the provider, and only then records
 * the binding. Raw keys and legacy `vault:` tokens are refused before any of
 * that. The tool is the agent-facing face of the same path plus the voice
 * listing and the per-agent defaults.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { isNarrationModelAlias, realtimeVoicesFor } from "../canon/voice-speech-models.js";
import { loadConfig } from "../config/config.js";
import { resolveCredentialLayout } from "../config/credential-paths.js";
import { getVaultService } from "../vault/runtime.js";
import type { VaultService } from "../vault/service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultRef } from "../vault/types.js";
import { type AgentVoiceConfig, getAgentVoiceConfig, setAgentVoiceConfig } from "./config.js";
import {
  listProviderVoices,
  listVoiceCredentials,
  resolveVoiceCredentials,
  validateVoiceCredential,
} from "./credentials.js";
import { readElevenLabsAccount, readElevenLabsVoice } from "./elevenlabs-api.js";
import { liveCallSpeechModel } from "./voice-models.js";

type VoiceProviderDefaults = {
  ttsVoiceId?: string;
  ttsVoiceName?: string;
};

/**
 * What set_voice stores when the call leaves a voice out. It stores no model
 * the call does not name: an agent with none follows the installation's voice
 * models (Admin > Voice), then the model catalogue's defaults, read at each call.
 */
function providerDefaults(provider: string): VoiceProviderDefaults | undefined {
  switch (provider) {
    case "elevenlabs":
      return {};
    case "openai":
      return { ttsVoiceId: "alloy", ttsVoiceName: "Alloy" };
    default:
      return undefined;
  }
}

/** What set_voice's result says about the models it did not store. */
const MODELS_FOLLOW_DEFAULTS =
  "Models this call did not name are not stored: the agent follows the installation's voice defaults (Admin > Voice Models), then the model catalogue's.";

const NativeVaultRefSchema = {
  type: "object",
  additionalProperties: false,
  required: ["source", "provider", "id"],
  properties: {
    source: { type: "string", const: "vault" },
    provider: { type: "string", const: "player-one" },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

const VOICE_BINDINGS_FILENAME = "voice-bindings.json";
const NATIVE_VAULT_REF_KEYS = new Set(["source", "provider", "id"]);
const RAW_CREDENTIAL_FIELDS = new Set([
  "accessToken",
  "apiKey",
  "apiToken",
  "api_key",
  "bearerToken",
  "credential",
  "key",
  "secret",
  "token",
  "value",
]);
const SUPPORTED_VOICE_PROVIDERS = new Set(["elevenlabs", "openai"]);

type VoiceCredentialBinding = {
  credentialId: string;
  provider: string;
  ref: VaultRef;
  preview: string;
  kind?: "shared" | "stt" | "tts";
  baseUrl?: string;
  updatedAt: number;
};

type VoiceBindingStore = {
  version: 1;
  credentials: Record<string, VoiceCredentialBinding>;
};

export class VoiceCredentialRefInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceCredentialRefInputError";
  }
}

function parseVoiceCredentialRef(value: unknown): VaultRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new VoiceCredentialRefInputError(
      "credentialRef must be the native VaultRef returned by secure browser capture; raw keys and legacy vault: tokens are rejected",
    );
  }
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => !NATIVE_VAULT_REF_KEYS.has(key))) {
    throw new VoiceCredentialRefInputError("credentialRef must contain only source, provider, and id");
  }
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (candidate.source !== "vault" || candidate.provider !== "player-one" || !id || id.length > 200) {
    throw new VoiceCredentialRefInputError("credentialRef must be a native Player One VaultRef object");
  }
  return { source: "vault", provider: "player-one", id };
}

function normaliseVoiceProvider(value: unknown): "elevenlabs" | "openai" {
  const provider = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!SUPPORTED_VOICE_PROVIDERS.has(provider)) {
    throw new VoiceCredentialRefInputError("provider must be 'elevenlabs' or 'openai'");
  }
  return provider as "elevenlabs" | "openai";
}

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

function rejectsRawCredentialInput(params: Record<string, unknown>): boolean {
  return Object.keys(params).some((key) => RAW_CREDENTIAL_FIELDS.has(key));
}

function voiceOperatorContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "voice-credential-link",
    projectId: projectId?.trim() || undefined,
    consumer: "voice-credential-link",
    purpose: "link a captured voice provider credential",
    operator: true,
  };
}

function voiceIntegrationContext(provider: string, projectId?: string): VaultAuthorizationContext {
  const principalId = `voice:${provider}`;
  return {
    principalType: "integration",
    principalId,
    projectId,
    consumer: principalId,
    purpose: "voice provider credential validation",
  };
}

async function ensureVoiceUseGrant(
  service: VaultService,
  context: VaultAuthorizationContext,
  itemId: string,
  provider: string,
): Promise<string | undefined> {
  const principalId = `voice:${provider}`;
  const grants = await service.listItemGrants(context, itemId);
  if (
    grants.some(
      (grant) =>
        grant.principalType === "integration" && grant.principalId === principalId && grant.actions.includes("use"),
    )
  ) {
    return undefined;
  }
  return (
    await service.grantItem(context, {
      itemId,
      principalType: "integration",
      principalId,
      actions: ["use"],
    })
  ).id;
}

async function revokeVoiceUseGrants(
  service: VaultService,
  context: VaultAuthorizationContext,
  itemId: string,
  provider: string,
): Promise<void> {
  const principalId = `voice:${provider}`;
  const grants = await service.listItemGrants(context, itemId);
  for (const grant of grants) {
    if (grant.principalType === "integration" && grant.principalId === principalId) {
      await service.revokeGrant(context, grant.id);
    }
  }
}

function voiceBindingsPath(stateDir: string): string {
  return path.join(resolveCredentialLayout({ stateDir }).stateCredentialsDir, VOICE_BINDINGS_FILENAME);
}

function readVoiceBindings(stateDir: string): VoiceBindingStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(voiceBindingsPath(stateDir), "utf8")) as Partial<VoiceBindingStore>;
    if (parsed.version === 1 && parsed.credentials && typeof parsed.credentials === "object") {
      return parsed as VoiceBindingStore;
    }
  } catch {
    // First native voice binding.
  }
  return { version: 1, credentials: {} };
}

function writeVoiceBindings(stateDir: string, store: VoiceBindingStore): void {
  const filePath = voiceBindingsPath(stateDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  const descriptor = fs.openSync(temporaryPath, "w", 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(store, null, 2)}\n`, "utf8");
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporaryPath, filePath);
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o600);
  }
}

function voiceMetadata(input: {
  provider: string;
  credentialId: string;
  previous: VaultItemMetadata;
}): VaultItemMetadata {
  const integration = `voice:${input.provider}`;
  return {
    kind: "api-key",
    title: input.previous.title,
    description: input.previous.description ?? `Credential used for shared ${input.provider} voice requests.`,
    tags: unique([...input.previous.tags, "voice", input.provider, "shared"]),
    aliases: unique([...input.previous.aliases, input.credentialId, input.provider, `${input.provider} voice`]),
    provenance: {
      ...input.previous.provenance,
      sourceType: input.previous.provenance?.sourceType ?? "voice-credential",
      sourceId: input.previous.provenance?.sourceId ?? `voice-credential:${input.credentialId}`,
      sourceName: input.previous.provenance?.sourceName ?? input.credentialId,
      provider: input.provider,
      accountHint: input.previous.provenance?.accountHint ?? "default",
      consumers: unique([...(input.previous.provenance?.consumers ?? []), integration]),
    },
  };
}

export async function linkVoiceCredentialRef(
  input: {
    provider: unknown;
    credentialRef: unknown;
    projectId?: string;
  },
  dependencies: {
    service?: VaultService;
    stateDir?: string;
    validateCredential?: typeof validateVoiceCredential;
  } = {},
): Promise<{ credentialId: string; provider: string; preview: string; ref: VaultRef }> {
  const provider = normaliseVoiceProvider(input.provider);
  const ref = parseVoiceCredentialRef(input.credentialRef);
  const context = voiceOperatorContext(input.projectId);
  const service = dependencies.service ?? (await getVaultService());
  const item = await service.getManagedItem(context, ref.id);
  if (item.status !== "active") {
    throw new VoiceCredentialRefInputError("credentialRef must reference an active vault item");
  }
  if (item.expiresAt !== undefined) {
    throw new VoiceCredentialRefInputError(
      "credentialRef must reference a permanent captured item, not a temporary secret entry",
    );
  }
  const expectedProjectId = input.projectId?.trim();
  if (expectedProjectId && item.projectId && item.projectId !== expectedProjectId) {
    throw new VoiceCredentialRefInputError("credentialRef belongs to a different project");
  }
  const provenanceProvider = item.metadata.provenance?.provider?.trim().toLowerCase();
  if (provenanceProvider && provenanceProvider !== provider) {
    throw new VoiceCredentialRefInputError("credentialRef provenance belongs to a different provider");
  }
  if (item.metadata.kind !== "api-key" && item.metadata.kind !== "secret-text") {
    throw new VoiceCredentialRefInputError("credentialRef must reference an API key or captured secret item");
  }

  const addedGrantId = await ensureVoiceUseGrant(service, context, item.id, provider);

  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(
      voiceIntegrationContext(provider, item.projectId ?? context.projectId),
      item.id,
    );
    await (dependencies.validateCredential ?? validateVoiceCredential)({
      provider,
      apiKey: material.toString("utf8"),
    });

    const credentialId = `voice:${provider}:default`;
    const metadata = voiceMetadata({ provider, credentialId, previous: item.metadata });
    if (JSON.stringify(metadata) !== JSON.stringify(item.metadata)) {
      await service.updateItemMetadata(context, item.id, metadata);
    }

    const stateDir = dependencies.stateDir ?? resolvePlayerOneStateDir();
    const bindings = readVoiceBindings(stateDir);
    const previous = bindings.credentials[credentialId];
    bindings.credentials[credentialId] = {
      credentialId,
      provider,
      ref,
      preview: "Stored securely",
      kind: previous?.kind ?? "shared",
      baseUrl: previous?.baseUrl,
      updatedAt: Date.now(),
    };
    writeVoiceBindings(stateDir, bindings);
    if (previous && previous.ref.id !== ref.id) {
      try {
        await revokeVoiceUseGrants(service, context, previous.ref.id, previous.provider);
      } catch (error) {
        bindings.credentials[credentialId] = previous;
        writeVoiceBindings(stateDir, bindings);
        await ensureVoiceUseGrant(service, context, previous.ref.id, previous.provider).catch(() => {});
        if (addedGrantId) {
          await service.revokeGrant(context, addedGrantId).catch(() => {});
        }
        throw error;
      }
    }
    return { credentialId, provider, preview: "Stored securely", ref };
  } catch (error) {
    if (addedGrantId) {
      await service.revokeGrant(context, addedGrantId).catch(() => {});
    }
    throw error;
  } finally {
    material?.fill(0);
  }
}

const VoiceSetupInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["save_credential", "list_voices", "set_voice", "get_config", "get_voice", "get_account"],
      description:
        "save_credential | list_voices | set_voice | get_config | get_voice (ElevenLabs: the models and accents a voice is verified on, and its stored settings) | get_account (ElevenLabs: plan and characters left)",
    },
    provider: { type: "string", enum: ["elevenlabs", "openai"] },
    credentialRef: {
      ...NativeVaultRefSchema,
      description:
        "Permanent native VaultRef returned by direct secure browser capture (save_credential). Raw keys and legacy vault: tokens are invalid.",
    },
    projectId: {
      type: "string",
      description: "Optional current project ID from the secure capture receipt.",
    },
    agentId: { type: "string", description: "Agent ID. Required for set_voice. Defaults to main for get_config." },
    ttsVoiceId: {
      type: "string",
      description: "The voice to set (set_voice) or inspect (get_voice; default: the agent's voice).",
    },
    ttsVoiceName: { type: "string" },
    ttsModel: {
      type: "string",
      description:
        "The speech model this agent speaks with (set_voice). Leave it out to follow the installation's voice defaults (Admin > Voice Models), then the model catalogue's. A model live calls cannot stream is stored, and the result's liveCalls says what calls speak with instead.",
    },
    ttsInstructions: { type: "string" },
    ttsSpeed: { type: "number", description: "TTS speed (0.7-1.2). set_voice only." },
    narrationModel: {
      type: "string",
      description:
        "Model id audio_say renders with for model \"narration\", on the agent's own provider. set_voice only; no provider needed. Unset: the provider's expressive narration model.",
    },
    narrationStability: {
      type: "number",
      description:
        'ElevenLabs stability (0 to 1) audio_say sends for model "narration" when the call sets none. set_voice only. Unset: the voice\'s own setting.',
    },
  },
} as const;

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function fail(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}

export function createVoiceCredentialSaveTool(
  dependencies: {
    linkCredential?: typeof linkVoiceCredentialRef;
  } = {},
) {
  return {
    name: "voice_setup",
    label: "Voice Setup",
    description:
      "Link securely captured voice credentials, list provider voices, inspect a voice or the ElevenLabs account, and set per-agent voice defaults, including the narration model audio_say uses for expressive delivery. save_credential accepts only a permanent native credentialRef from direct browser capture, never a raw key or legacy vault: token.",
    parameters: VoiceSetupInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as string;
      if (rejectsRawCredentialInput(params)) {
        return fail(
          "raw_credential_rejected",
          "Raw keys and legacy vault: tokens are not accepted. Use credentialRef from secure browser capture.",
        );
      }
      let credentialRef: VaultRef | undefined;
      if (params.credentialRef !== undefined) {
        try {
          credentialRef = parseVoiceCredentialRef(params.credentialRef);
        } catch (error) {
          return fail("invalid_credential_ref", error instanceof Error ? error.message : String(error));
        }
      }
      try {
        switch (action) {
          case "save_credential": {
            const provider = params.provider;
            if (!provider || !credentialRef) {
              return fail("missing_params", "provider and credentialRef required");
            }
            const r = await (dependencies.linkCredential ?? linkVoiceCredentialRef)({
              provider,
              credentialRef,
              projectId: typeof params.projectId === "string" ? params.projectId.trim() || undefined : undefined,
            });
            return ok({
              credentialId: r.credentialId,
              provider: r.provider,
              preview: r.preview,
              validated: true,
            });
          }

          case "list_voices": {
            const provider = (params.provider as string) || "elevenlabs";
            const creds = listVoiceCredentials();
            const cred = creds.find((c) => c.provider === provider);
            if (!cred) {
              return fail("no_credential", `No ${provider} credential. Link one first.`);
            }
            const voices = await listProviderVoices({ provider, credentialId: cred.credentialId });
            // What the provider states about a voice (gender, accent,
            // description, use case) rides along where it states it, so a
            // voice can be chosen by more than its name.
            return ok({
              voices: voices.map((v) => ({
                id: v.voiceId,
                name: v.name,
                category: v.category,
                ...(v.gender ? { gender: v.gender } : {}),
                ...(v.accent ? { accent: v.accent } : {}),
                ...(v.description ? { description: v.description } : {}),
                ...(v.useCase ? { useCase: v.useCase } : {}),
              })),
            });
          }

          case "set_voice": {
            const agentId = params.agentId as string;
            if (!agentId) {
              return fail("missing_params", "agentId is required for set_voice");
            }
            const provider = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
            const changesVoice = Boolean(params.ttsVoiceId || params.ttsVoiceName || params.ttsModel);
            if (changesVoice && !provider) {
              return fail(
                "missing_params",
                "provider is required when setting a voice or TTS model. Use 'elevenlabs' or 'openai'.",
              );
            }
            const defaults = provider ? providerDefaults(provider) : undefined;
            if (provider && !defaults) {
              return fail("invalid_provider", "provider must be 'elevenlabs' or 'openai'");
            }
            if (provider && !listVoiceCredentials().some((credential) => credential.provider === provider)) {
              return fail(
                "no_credential",
                `No ${provider} credential is connected. Link and validate a captured credential first.`,
              );
            }
            // Stored as given, like ttsModel: the provider refuses an id it does
            // not know when audio_say renders. Only the alias itself is refused,
            // because a stored "narration" would name no model at all.
            const narrationModel = typeof params.narrationModel === "string" ? params.narrationModel.trim() : "";
            if (isNarrationModelAlias(narrationModel)) {
              return fail("invalid_model", "narrationModel must be a model id, not the alias itself.");
            }
            const narrationStability = params.narrationStability;
            if (
              narrationStability !== undefined &&
              narrationStability !== null &&
              (typeof narrationStability !== "number" ||
                !Number.isFinite(narrationStability) ||
                narrationStability < 0 ||
                narrationStability > 1)
            ) {
              return fail("invalid_voice_settings", "narrationStability must be a number from 0 to 1.");
            }
            const rawVoiceId = typeof params.ttsVoiceId === "string" ? params.ttsVoiceId.trim() : "";
            // OpenAI's built-in IDs are lowercase names. ElevenLabs IDs are
            // opaque and case-sensitive, so never normalise those values.
            const voiceId = provider === "openai" ? rawVoiceId.toLowerCase() : rawVoiceId;
            // A provider with built-in voices (OpenAI's live calls run on its
            // realtime model) takes only the voices that model lists.
            const builtInVoices = provider ? realtimeVoicesFor(provider) : undefined;
            if (voiceId && builtInVoices && !builtInVoices.includes(voiceId)) {
              return fail(
                "invalid_voice",
                `Unknown OpenAI voice '${voiceId}'. Run list_voices for openai and choose one of the returned IDs.`,
              );
            }
            if (provider === "elevenlabs" && !voiceId) {
              return fail(
                "missing_params",
                "ttsVoiceId is required for ElevenLabs. Run list_voices and choose one of the returned IDs.",
              );
            }
            // A model stored for another provider cannot run on this one, so a
            // provider change drops it unless the call names a new one.
            const stored = provider ? getAgentVoiceConfig(agentId) : null;
            const ttsModel = typeof params.ttsModel === "string" ? params.ttsModel.trim() : "";
            const remove: Array<keyof AgentVoiceConfig> = [];
            if (stored?.ttsProvider && stored.ttsProvider !== provider) {
              if (!ttsModel) {
                remove.push("ttsModel");
              }
              if (!narrationModel) {
                remove.push("narrationModel");
              }
            }
            if (stored?.sttProvider && stored.sttProvider !== provider) {
              remove.push("sttModel");
            }
            const patch: Partial<AgentVoiceConfig> = {
              sttProvider: provider || undefined,
              ttsProvider: provider || undefined,
              ttsVoiceId: voiceId || defaults?.ttsVoiceId,
              ttsVoiceName: (params.ttsVoiceName as string | undefined) || defaults?.ttsVoiceName,
              ttsModel: ttsModel || undefined,
              ttsInstructions: params.ttsInstructions as string | undefined,
              ttsSpeed: params.ttsSpeed != null ? Number(params.ttsSpeed) : undefined,
              narrationModel: narrationModel || undefined,
              narrationStability: typeof narrationStability === "number" ? narrationStability : undefined,
            };
            const config =
              remove.length > 0
                ? setAgentVoiceConfig(agentId, patch, undefined, { remove })
                : setAgentVoiceConfig(agentId, patch);
            // A model a live call cannot speak with is stored all the same
            // (audio_say and channel replies use it); the result says what
            // live calls speak with instead.
            const live = ttsModel && provider ? liveCallSpeechModel(loadConfig(), provider, ttsModel) : undefined;
            return ok({
              agentId,
              config,
              models: MODELS_FOLLOW_DEFAULTS,
              ...(live?.unfit
                ? {
                    liveCalls: live.model
                      ? `${live.unfit} is not served on the socket live calls stream over, so this agent's live calls speak with ${live.model}. audio_say and channel replies use ${live.unfit}.`
                      : `${live.unfit} is not served on the socket live calls stream over, and no other ${provider} speech model is, so this agent cannot take live calls on ${provider}.`,
                  }
                : {}),
            });
          }

          case "get_config": {
            const agentId = (params.agentId as string) || "main";
            const config = getAgentVoiceConfig(agentId);
            const creds = listVoiceCredentials();
            return ok({
              agentId,
              config: config || {},
              credentials: creds.map((c) => ({ id: c.credentialId, provider: c.provider, preview: c.preview })),
            });
          }

          case "get_voice":
          case "get_account": {
            const agentId = (params.agentId as string) || "main";
            const stored = getAgentVoiceConfig(agentId);
            const provider =
              (typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "") ||
              stored?.ttsProvider ||
              "elevenlabs";
            if (provider !== "elevenlabs") {
              return fail("unsupported_provider", `${action} reads from ElevenLabs only.`);
            }
            const { ttsApiKey, ttsBaseUrl } = await resolveVoiceCredentials({ ttsProvider: "elevenlabs" });
            if (!ttsApiKey) {
              return fail("no_credential", "No elevenlabs credential is connected. Link one first.");
            }
            if (action === "get_account") {
              const read = await readElevenLabsAccount({ apiKey: ttsApiKey, baseUrl: ttsBaseUrl });
              return read.ok ? ok({ provider, account: read.account }) : fail(read.reason, read.message);
            }
            const voiceId =
              (typeof params.ttsVoiceId === "string" && params.ttsVoiceId.trim()) ||
              (stored?.ttsProvider === "elevenlabs" ? stored.ttsVoiceId : undefined);
            if (!voiceId) {
              return fail("missing_params", "ttsVoiceId is required: this agent has no ElevenLabs voice set.");
            }
            return ok({
              provider,
              voice: await readElevenLabsVoice({ apiKey: ttsApiKey, baseUrl: ttsBaseUrl, voiceId }),
            });
          }

          default:
            return fail("unknown_action", `Unknown: ${action}`);
        }
      } catch (error) {
        return fail(
          error instanceof VoiceCredentialRefInputError ? "invalid_credential_ref" : "error",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
}
