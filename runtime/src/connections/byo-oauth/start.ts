import type { VaultSearchResult, VaultService } from "../../vault/service.js";
import { VaultAccessDeniedError } from "../../vault/service.js";
import type { VaultRef } from "../../vault/types.js";
import { BROKERED_CLIENT_TAG, isBrokeredAdapterId } from "../brokered/bundle.js";
import { startBrokeredConnection } from "../brokered/flow.js";
import {
  connectionOperatorContext,
  newOAuthState,
  normalizeConnectionOrigin,
  optionalText,
  parseVaultRef,
} from "../google-workspace-config.js";
import { reconnectAccountHint } from "../reconnect-hint.js";
import type { ConnectionCallerContext } from "../types.js";
import { parseByoClientMaterial, parseByoOAuthBundle } from "./bundle.js";
import { normalizeSetupOptions, stateToken, type ByoAdapterContext } from "./context.js";
import type { ByoOAuthClient, ByoOAuthProviderDescriptor } from "./types.js";
import {
  assertClientSource,
  callerSession,
  callerVaultContext,
  isConnectedItem,
  setupConsumer,
  setupContext,
  type ClientSource,
} from "./vault-items.js";

const INTENT_TTL_MS = 15 * 60_000;

export async function requireVaultUse(
  service: VaultService,
  caller: ConnectionCallerContext,
  itemId: string,
): Promise<VaultSearchResult> {
  const access = await service.checkItemAccess(callerVaultContext(caller), { itemId, mode: "use" });
  if (!access.allowed) {
    throw new VaultAccessDeniedError();
  }
  return access.item;
}

/** The client a connection starts from: the captured secret, or the client inside an existing connection. */
export function clientFromMaterial(input: {
  descriptor: ByoOAuthProviderDescriptor;
  source: ClientSource;
  material: Uint8Array;
  options: { clientId?: string; clientOptions: Record<string, string> };
}): ByoOAuthClient {
  if (input.source === "connected-bundle") {
    const bundle = parseByoOAuthBundle(input.material, input.descriptor.id);
    return {
      clientId: input.options.clientId ?? bundle.clientId,
      clientSecret: bundle.clientSecret, // secret-scan-ok: parsed Vault material
      options: { ...bundle.options, ...input.options.clientOptions },
    };
  }
  return parseByoClientMaterial({ material: input.material, options: input.options, label: input.descriptor.label });
}

export function buildAuthorisationUrl(input: {
  descriptor: ByoOAuthProviderDescriptor;
  client: ByoOAuthClient;
  callbackUrl: string;
  state: string;
  /** The account a reconnect signs in again, so the provider opens on it instead of asking. */
  accountHint?: string;
}): string {
  const { descriptor, client } = input;
  const url = new URL(descriptor.authorizeUrl(client.options));
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", input.callbackUrl);
  url.searchParams.set("response_type", "code");
  if (descriptor.requestedScopes.length > 0) {
    url.searchParams.set("scope", descriptor.requestedScopes.join(" "));
  }
  const accountHint = descriptor.accountHintParam ? input.accountHint : undefined;
  for (const [key, value] of Object.entries(descriptor.extraAuthorizeParams?.(client.options, { accountHint }) ?? {})) {
    url.searchParams.set(key, value);
  }
  if (descriptor.accountHintParam && accountHint) {
    url.searchParams.set(descriptor.accountHintParam, accountHint);
  }
  url.searchParams.set("state", input.state);
  return url.toString();
}

export function connectionRequirements(context: ByoAdapterContext, input: Record<string, unknown>) {
  const { descriptor } = context;
  const options = normalizeSetupOptions(descriptor, input);
  return {
    ...(options.clientId ? { clientId: options.clientId } : {}),
    ...options.clientOptions,
    callbackUrl: context.callbackUrl(),
    scopes: [...descriptor.requestedScopes],
    ...descriptor.requirements(options.clientOptions),
  };
}

export async function startConnection(
  context: ByoAdapterContext,
  input: { credentialRef: VaultRef; options: Record<string, unknown>; caller: ConnectionCallerContext },
): Promise<Record<string, unknown>> {
  const { descriptor, deps } = context;
  const sessionKey = callerSession(input.caller);
  const options = normalizeSetupOptions(descriptor, input.options);
  const redirectUri = context.callbackUrl();
  const now = context.now();
  const expiresAt = now + INTENT_TTL_MS;
  const ref = parseVaultRef(input.credentialRef);
  const service = await context.vault();
  const authorised = await requireVaultUse(service, input.caller, ref.id);
  const management = connectionOperatorContext(authorised.projectId);
  const item = await service.getManagedItem(management, authorised.id);
  if (
    isBrokeredAdapterId(descriptor.id) &&
    item.metadata.tags.includes(BROKERED_CLIENT_TAG) &&
    isConnectedItem(descriptor, item)
  ) {
    return await startBrokeredConnection({
      adapter: descriptor.id,
      options: input.options,
      caller: input.caller,
      existingItem: item,
      deps: {
        store: deps.store,
        clients: deps.connectionClients,
        callbackUrlOverride: deps.callbackUrls?.[descriptor.id],
        env: deps.env,
        now: deps.now,
        stateToken: deps.stateToken,
        requestTimeoutMs: deps.requestTimeoutMs,
        logger: deps.logger,
      },
    });
  }
  const source = assertClientSource(descriptor, item);
  const setupGrant = await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: setupConsumer(descriptor),
    projectId: item.projectId,
    actions: ["use"],
    expiresAt,
  });
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(setupContext(descriptor, item.projectId), item.id);
    const client = clientFromMaterial({ descriptor, source, material, options });
    const state = stateToken(descriptor, (deps.stateToken ?? newOAuthState)());
    deps.store.prune(now);
    deps.store.create({
      id: state,
      adapter: descriptor.id,
      sessionKey,
      agentId: optionalText(input.caller.agentId, 200),
      projectId: optionalText(input.caller.projectId, 200),
      origin: normalizeConnectionOrigin(input.caller.origin),
      credentialItemId: item.id,
      setupGrantId: setupGrant.id,
      // Non-secret routing metadata only: the secret stays in the Vault item.
      options: { clientId: client.clientId, ...client.options },
      scopes: [...descriptor.requestedScopes],
      callbackUrl: redirectUri,
      status: "pending",
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });
    return {
      connectionId: state,
      authorizationUrl: buildAuthorisationUrl({
        descriptor,
        client,
        callbackUrl: redirectUri,
        state,
        accountHint: reconnectAccountHint(item, source),
      }),
      expiresAt,
      callbackUrl: redirectUri,
      scopes: [...descriptor.requestedScopes],
      clientId: client.clientId,
      ...client.options,
    };
  } catch (error) {
    await service.revokeGrant(management, setupGrant.id).catch(() => undefined);
    throw error;
  } finally {
    material?.fill(0);
  }
}
