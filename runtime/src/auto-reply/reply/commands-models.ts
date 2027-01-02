import {
  buildModelsKeyboard,
  buildProviderKeyboard,
  calculateTotalPages,
  getModelsPageSize,
  type ProviderInfo,
} from "../../../extensions/telegram/api.js";
import { resolveAgentDir, resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolveModelAuthLabel } from "../../agents/model-auth-label.js";
import { loadModelCatalog } from "../../agents/model-catalog.js";
import {
  buildAllowedModelSet,
  buildModelAliasIndex,
  normalizeProviderId,
  resolveDefaultModelForAgent,
  resolveModelRefFromString,
} from "../../agents/model-selection.js";
import { payingPoolIdOf } from "../../agents/routing/session-pool-rule.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolvePoolOfSessionRow } from "../../sessions/model-pool-refusal.js";
import { accountNoteFor, type AccountChat } from "../account-visibility.js";
import { formatProviderModelRef, stripTrailingProfileFromModelRef } from "../model-runtime.js";
import type { ReplyPayload } from "../types.js";
import { rejectBasicUnauthorizedCommand } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";

const PAGE_SIZE_DEFAULT = 20;
const PAGE_SIZE_MAX = 100;

export type ModelsProviderData = {
  byProvider: Map<string, Set<string>>;
  providers: string[];
  /** The router's default model; absent with no provider connected. */
  resolvedDefault?: { provider: string; model: string };
};

/**
 * Build provider/model data from config and catalog.
 * Exported for reuse by callback handlers.
 */
export async function buildModelsProviderData(cfg: PlayerOneConfig, agentId?: string): Promise<ModelsProviderData> {
  const resolvedDefault = resolveDefaultModelForAgent({
    cfg,
    agentId,
  });
  // The provider a bare id is read against: the default's. With none, a bare
  // id resolves through the catalogue.
  const defaultProvider = resolvedDefault?.provider;

  const catalog = await loadModelCatalog({ config: cfg });
  const allowed = buildAllowedModelSet({
    cfg,
    catalog,
    defaultProvider,
    defaultModel: resolvedDefault?.model,
    agentId,
  });

  const aliasIndex = buildModelAliasIndex({
    cfg,
    defaultProvider,
  });

  const byProvider = new Map<string, Set<string>>();
  const add = (p: string, m: string) => {
    const key = normalizeProviderId(p);
    const model = stripTrailingProfileFromModelRef(m);
    if (!key || !model) {
      return;
    }
    const set = byProvider.get(key) ?? new Set<string>();
    set.add(model);
    byProvider.set(key, set);
  };

  const addRawModelRef = (raw?: string) => {
    const trimmed = stripTrailingProfileFromModelRef(raw ?? "");
    if (!trimmed) {
      return;
    }
    const resolved = resolveModelRefFromString({
      raw: trimmed,
      defaultProvider,
      cfg,
      aliasIndex,
    });
    if (!resolved) {
      return;
    }
    add(resolved.ref.provider, resolved.ref.model);
  };

  const addModelConfigEntries = () => {
    const modelConfig = cfg.agents?.defaults?.model;
    if (typeof modelConfig === "string") {
      addRawModelRef(modelConfig);
    } else if (modelConfig && typeof modelConfig === "object") {
      addRawModelRef(modelConfig.primary);
      for (const fallback of modelConfig.fallbacks ?? []) {
        addRawModelRef(fallback);
      }
    }

    const imageConfig = cfg.agents?.defaults?.imageModel;
    if (typeof imageConfig === "string") {
      addRawModelRef(imageConfig);
    } else if (imageConfig && typeof imageConfig === "object") {
      addRawModelRef(imageConfig.primary);
      for (const fallback of imageConfig.fallbacks ?? []) {
        addRawModelRef(fallback);
      }
    }
  };

  for (const entry of allowed.allowedCatalog) {
    add(entry.provider, entry.id);
  }

  // Include config-only allowlist keys that aren't in the curated catalog.
  for (const raw of Object.keys(cfg.agents?.defaults?.models ?? {})) {
    addRawModelRef(raw);
  }

  // Ensure configured defaults/fallbacks/image models show up even when the
  // curated catalog doesn't know about them (custom providers, dev builds, etc.).
  if (resolvedDefault) {
    add(resolvedDefault.provider, resolvedDefault.model);
  }
  addModelConfigEntries();

  const providers = [...byProvider.keys()].toSorted();
  const displayDefault = resolvedDefault
    ? {
        provider: resolvedDefault.provider,
        model: stripTrailingProfileFromModelRef(resolvedDefault.model),
      }
    : undefined;

  return { byProvider, providers, resolvedDefault: displayDefault };
}

function formatProviderLine(params: { provider: string; count: number }): string {
  return `- ${params.provider} (${params.count})`;
}

function parseModelsArgs(raw: string): {
  provider?: string;
  page: number;
  pageSize: number;
  all: boolean;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { page: 1, pageSize: PAGE_SIZE_DEFAULT, all: false };
  }

  const tokens = trimmed.split(/\s+/g).filter(Boolean);
  const provider = tokens[0]?.trim();

  let page = 1;
  let all = false;
  for (const token of tokens.slice(1)) {
    const lower = token.toLowerCase();
    if (lower === "all" || lower === "--all") {
      all = true;
      continue;
    }
    if (lower.startsWith("page=")) {
      const value = Number.parseInt(lower.slice("page=".length), 10);
      if (Number.isFinite(value) && value > 0) {
        page = value;
      }
      continue;
    }
    if (/^[0-9]+$/.test(lower)) {
      const value = Number.parseInt(lower, 10);
      if (Number.isFinite(value) && value > 0) {
        page = value;
      }
    }
  }

  let pageSize = PAGE_SIZE_DEFAULT;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower.startsWith("limit=") || lower.startsWith("size=")) {
      const rawValue = lower.slice(lower.indexOf("=") + 1);
      const value = Number.parseInt(rawValue, 10);
      if (Number.isFinite(value) && value > 0) {
        pageSize = Math.min(PAGE_SIZE_MAX, value);
      }
    }
  }

  return {
    provider: provider ? normalizeProviderId(provider) : undefined,
    page,
    pageSize,
    all,
  };
}

function resolveModelsAccountChat(params: {
  cfg: PlayerOneConfig;
  sessionEntry?: SessionEntry;
  accountChat?: AccountChat;
}): AccountChat | undefined {
  if (!params.accountChat) {
    return undefined;
  }
  if (params.accountChat.sandboxed !== undefined) {
    return params.accountChat;
  }
  const sessionKey = params.accountChat.sessionKey?.trim();
  const sessionId = params.sessionEntry?.sessionId?.trim();
  if (!sessionKey && !sessionId) {
    return {
      ...params.accountChat,
      sandboxed: true,
    };
  }
  return {
    ...params.accountChat,
    sandboxed: sessionSandboxedOrUnknown({
      cfg: params.cfg,
      ...(sessionKey ? { sessionKey } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),
  };
}

/** The provider with its account, or with the sign-in type alone and the note that stands in for the account. */
function resolveProviderLabel(params: {
  provider: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  sessionEntry?: SessionEntry;
  agentId?: string;
  accountChat?: AccountChat;
}): { providerLabel: string; accountNote?: string } {
  const accountNote = accountNoteFor(resolveModelsAccountChat(params));
  const sessionKey = params.accountChat?.sessionKey;
  const authLabel = resolveModelAuthLabel({
    provider: params.provider,
    cfg: params.cfg,
    sessionEntry: params.sessionEntry,
    agentDir: params.agentDir,
    ...(sessionKey
      ? {
          poolId: payingPoolIdOf(
            resolvePoolOfSessionRow({
              entry: params.sessionEntry,
              sessionKey,
              agentId: params.agentId ?? resolveSessionAgentId({ sessionKey, config: params.cfg }),
            }),
          ),
        }
      : {}),
    hideAccount: accountNote !== undefined,
  });
  if (!authLabel || authLabel === "unknown") {
    return { providerLabel: params.provider };
  }
  return { providerLabel: `${params.provider} · 🔑 ${authLabel}`, accountNote };
}

export function formatModelsAvailableHeader(params: {
  provider: string;
  total: number;
  cfg: PlayerOneConfig;
  agentDir?: string;
  sessionEntry?: SessionEntry;
  /** The chat the header is shown in. Left out, the account is hidden. Its `sessionKey` names its account pool. */
  accountChat?: AccountChat;
}): string {
  const { providerLabel, accountNote } = resolveProviderLabel(params);
  const header = `Models (${providerLabel}) — ${params.total} available`;
  return accountNote ? `${header}\n${accountNote}` : header;
}

export async function resolveModelsCommandReply(params: {
  cfg: PlayerOneConfig;
  commandBodyNormalized: string;
  surface?: string;
  currentModel?: string;
  agentId?: string;
  agentDir?: string;
  sessionEntry?: SessionEntry;
  /** The chat the reply goes to. Left out, the account is hidden. Its `sessionKey` names its account pool. */
  accountChat?: AccountChat;
}): Promise<ReplyPayload | null> {
  const body = params.commandBodyNormalized.trim();
  if (!body.startsWith("/models")) {
    return null;
  }

  const argText = body.replace(/^\/models\b/i, "").trim();
  const { provider, page, pageSize, all } = parseModelsArgs(argText);

  const { byProvider, providers } = await buildModelsProviderData(params.cfg, params.agentId);
  const isTelegram = params.surface === "telegram";

  // Provider list (no provider specified)
  if (!provider) {
    // For Telegram: show buttons if there are providers
    if (isTelegram && providers.length > 0) {
      const providerInfos: ProviderInfo[] = providers.map((p) => ({
        id: p,
        count: byProvider.get(p)?.size ?? 0,
      }));
      const buttons = buildProviderKeyboard(providerInfos);
      const text = "Select a provider:";
      return {
        text,
        channelData: { telegram: { buttons } },
      };
    }

    // Text fallback for non-Telegram surfaces
    const lines: string[] = [
      "Providers:",
      ...providers.map((p) => formatProviderLine({ provider: p, count: byProvider.get(p)?.size ?? 0 })),
      "",
      "Use: `/models <provider>`",
      "Switch: `/model <provider/model>`",
    ];
    return { text: lines.join("\n") };
  }

  if (!byProvider.has(provider)) {
    const lines: string[] = [
      `Unknown provider: ${provider}`,
      "",
      "Available providers:",
      ...providers.map((p) => `- ${p}`),
      "",
      "Use: `/models <provider>`",
    ];
    return { text: lines.join("\n") };
  }

  const models = [...(byProvider.get(provider) ?? new Set<string>())].toSorted();
  const total = models.length;
  const { providerLabel, accountNote } = resolveProviderLabel({ ...params, provider });

  if (total === 0) {
    const lines: string[] = [
      `Models (${providerLabel}) — none`,
      ...(accountNote ? [accountNote] : []),
      "",
      "Browse: /models",
      "Switch: `/model <provider/model>`",
    ];
    return { text: lines.join("\n") };
  }

  // For Telegram: use button-based model list with inline keyboard pagination
  if (isTelegram) {
    const telegramPageSize = getModelsPageSize();
    const totalPages = calculateTotalPages(total, telegramPageSize);
    const safePage = Math.max(1, Math.min(page, totalPages));

    const buttons = buildModelsKeyboard({
      provider,
      models,
      currentModel: params.currentModel,
      currentPage: safePage,
      totalPages,
      pageSize: telegramPageSize,
    });

    const text = formatModelsAvailableHeader({ ...params, provider, total });
    return {
      text,
      channelData: { telegram: { buttons } },
    };
  }

  // Text fallback for non-Telegram surfaces
  const effectivePageSize = all ? total : pageSize;
  const pageCount = effectivePageSize > 0 ? Math.ceil(total / effectivePageSize) : 1;
  const safePage = all ? 1 : Math.max(1, Math.min(page, pageCount));

  if (!all && page !== safePage) {
    const lines: string[] = [
      `Page out of range: ${page} (valid: 1-${pageCount})`,
      "",
      `Try: /models ${provider} ${safePage}`,
      `All: /models ${provider} all`,
    ];
    return { text: lines.join("\n") };
  }

  const startIndex = (safePage - 1) * effectivePageSize;
  const endIndexExclusive = Math.min(total, startIndex + effectivePageSize);
  const pageModels = models.slice(startIndex, endIndexExclusive);

  const header = `Models (${providerLabel}) — showing ${startIndex + 1}-${endIndexExclusive} of ${total} (page ${safePage}/${pageCount})`;

  const lines: string[] = accountNote ? [header, accountNote] : [header];
  for (const id of pageModels) {
    lines.push(`- ${provider}/${id}`);
  }

  lines.push("", "Switch: `/model <provider/model>`");
  if (!all && safePage < pageCount) {
    lines.push(`More: /models ${provider} ${safePage + 1}`);
  }
  if (!all) {
    lines.push(`All: /models ${provider} all`);
  }

  const payload: ReplyPayload = { text: lines.join("\n") };
  return payload;
}

export const handleModelsCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }
  const commandBodyNormalized = params.command.commandBodyNormalized.trim();
  if (!commandBodyNormalized.startsWith("/models")) {
    return null;
  }
  const unauthorized = rejectBasicUnauthorizedCommand(params, "/models");
  if (unauthorized) {
    return unauthorized;
  }

  const modelsAgentId =
    params.agentId ??
    resolveSessionAgentId({
      sessionKey: params.sessionKey,
      config: params.cfg,
    });
  const modelsAgentDir = resolveAgentDir(params.cfg, modelsAgentId);

  const reply = await resolveModelsCommandReply({
    cfg: params.cfg,
    commandBodyNormalized,
    surface: params.ctx.Surface,
    currentModel: params.model ? formatProviderModelRef(params.provider, params.model) : undefined,
    agentId: modelsAgentId,
    agentDir: modelsAgentDir,
    sessionEntry: params.sessionEntry,
    accountChat: {
      forOwner: params.command.senderIsOwner,
      sandboxed: sessionSandboxedOrUnknown({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        sessionId: params.sessionEntry?.sessionId,
      }),
      sessionKey: params.sessionKey,
      isGroup: params.isGroup,
      chatType: params.sessionEntry?.chatType,
    },
  });
  if (!reply) {
    return null;
  }
  return { reply, shouldContinue: false };
};
