import { createHash } from "node:crypto";
import { isChannelOwnerSender } from "player-one/plugin-sdk/command-auth";
import {
  normalizeProviderId,
  resolveStorePath,
  resolveStoredModelOverride,
  SessionStore,
  type ModelsProviderData,
  type PlayerOneConfig,
} from "../runtime-api.js";
import type { MattermostInteractiveButtonInput } from "./interactions.js";

const MATTERMOST_MODEL_PICKER_CONTEXT_KEY = "oc_model_picker";
const MODELS_PAGE_SIZE = 8;
const ACTION_IDS = {
  providers: "mdlprov",
  list: "mdllist",
  select: "mdlsel",
  back: "mdlback",
} as const;

export type MattermostModelPickerEntry =
  | { kind: "summary" }
  | { kind: "providers" }
  | { kind: "models"; provider: string };

export type MattermostModelPickerState =
  | { action: "providers"; ownerUserId: string }
  | { action: "back"; ownerUserId: string }
  | { action: "list"; ownerUserId: string; provider: string; page: number }
  | { action: "select"; ownerUserId: string; provider: string; page: number; model: string };

export type MattermostModelPickerRenderedView = {
  text: string;
  buttons: MattermostInteractiveButtonInput[][];
};

const TRAILING_MODEL_BRACKET =
  /^([\s\S]*?)(\s*\[\s*(?:(?:default|off|minimal|low|medium|high|xhigh|max|adaptive)(?:\s*,\s*harness\s*=\s*(?:auto|arc|claude|codex|kimi|opencode|copilot|antigravity))?|harness\s*=\s*(?:auto|arc|claude|codex|kimi|opencode|copilot|antigravity)(?:\s*,\s*(?:default|off|minimal|low|medium|high|xhigh|max|adaptive))?)\s*\])$/i;

function stripProfileSuffix(value: string): string {
  let cursor = value.startsWith("@") ? 1 : 0;
  while (cursor < value.length) {
    const at = value.indexOf("@", cursor);
    if (at <= 0 || at >= value.length - 1) {
      break;
    }
    if (value[at - 1] === "/") {
      const nextSlash = value.indexOf("/", at + 1);
      if (nextSlash > at + 1 && !value.slice(at + 1, nextSlash).includes(":")) {
        cursor = nextSlash + 1;
        continue;
      }
    }
    if (/^\d{8}(?:@|$)/.test(value.slice(at + 1))) {
      cursor = at + 9;
      continue;
    }
    const before = value.slice(0, at).trim();
    if (before && !before.endsWith("/")) {
      return before;
    }
    break;
  }
  return value;
}

function stripMattermostModelProfileSuffix(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || !trimmed.includes("@")) {
    return trimmed;
  }
  const bracketMatch = TRAILING_MODEL_BRACKET.exec(trimmed);
  if (bracketMatch) {
    const base = bracketMatch[1].trim();
    const strippedBase = stripProfileSuffix(base);
    if (strippedBase !== base) {
      return `${strippedBase}${bracketMatch[2].trim()}`;
    }
  }
  return stripProfileSuffix(trimmed);
}

function splitModelRef(modelRef?: string | null, preserveAccount = false): { provider: string; model: string } | null {
  const trimmed = modelRef?.trim();
  const match = trimmed?.match(/^([^/]+)\/(.+)$/u);
  if (!match) {
    return null;
  }
  const provider = normalizeProviderId(match[1]);
  // Mattermost copy normalizes accidental whitespace and omits trailing account selectors unless explicitly allowed.
  const model = preserveAccount ? match[2].trim() : stripMattermostModelProfileSuffix(match[2]);
  if (!provider || !model) {
    return null;
  }
  return { provider, model };
}

function normalizePage(value: number | undefined): number {
  if (!Number.isFinite(value)) {
    return 1;
  }
  return Math.max(1, Math.floor(value as number));
}

function paginateItems<T>(items: T[], page?: number, pageSize = MODELS_PAGE_SIZE) {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.max(1, Math.min(normalizePage(page), totalPages));
  const start = (safePage - 1) * pageSize;
  return {
    items: items.slice(start, start + pageSize),
    page: safePage,
    totalPages,
    hasPrev: safePage > 1,
    hasNext: safePage < totalPages,
    totalItems: items.length,
  };
}

function buildContext(state: MattermostModelPickerState): Record<string, unknown> {
  return {
    [MATTERMOST_MODEL_PICKER_CONTEXT_KEY]: true,
    ...state,
  };
}

function buildButtonId(state: MattermostModelPickerState): string {
  const digest = createHash("sha256").update(JSON.stringify(state)).digest("hex").slice(0, 12);
  return `${ACTION_IDS[state.action]}${digest}`;
}

function buildButton(params: {
  action: MattermostModelPickerState["action"];
  ownerUserId: string;
  text: string;
  provider?: string;
  page?: number;
  model?: string;
  style?: "default" | "primary" | "danger";
}): MattermostInteractiveButtonInput {
  const baseState =
    params.action === "providers" || params.action === "back"
      ? {
          action: params.action,
          ownerUserId: params.ownerUserId,
        }
      : params.action === "list"
        ? {
            action: "list" as const,
            ownerUserId: params.ownerUserId,
            provider: normalizeProviderId(params.provider ?? ""),
            page: normalizePage(params.page),
          }
        : {
            action: "select" as const,
            ownerUserId: params.ownerUserId,
            provider: normalizeProviderId(params.provider ?? ""),
            page: normalizePage(params.page),
            model: String(params.model ?? "").trim(),
          };

  return {
    // Mattermost requires action IDs to be unique within a post.
    id: buildButtonId(baseState),
    text: params.text,
    ...(params.style ? { style: params.style } : {}),
    context: buildContext(baseState),
  };
}

function getProviderModels(data: ModelsProviderData, provider: string): string[] {
  return [...(data.byProvider.get(normalizeProviderId(provider)) ?? new Set<string>())].toSorted();
}

function formatCurrentModelLine(currentModel?: string, preserveAccount = false): string {
  const parsed = splitModelRef(currentModel, preserveAccount);
  if (!parsed) {
    return "Current: default";
  }
  return `Current: ${parsed.provider}/${parsed.model}`;
}

export function resolveMattermostModelPickerEntry(commandText: string): MattermostModelPickerEntry | null {
  const normalized = commandText.trim().replace(/\s+/g, " ");
  if (/^\/model$/i.test(normalized)) {
    return { kind: "summary" };
  }
  if (/^\/models$/i.test(normalized)) {
    return { kind: "providers" };
  }
  const providerMatch = normalized.match(/^\/models\s+(\S+)$/i);
  if (!providerMatch?.[1]) {
    return null;
  }
  return {
    kind: "models",
    provider: normalizeProviderId(providerMatch[1]),
  };
}

export function parseMattermostModelPickerContext(context: Record<string, unknown>): MattermostModelPickerState | null {
  if (!context || context[MATTERMOST_MODEL_PICKER_CONTEXT_KEY] !== true) {
    return null;
  }

  const ownerUserId = String(context.ownerUserId ?? "").trim();
  const action = String(context.action ?? "").trim();
  if (!ownerUserId) {
    return null;
  }

  if (action === "providers" || action === "back") {
    return { action, ownerUserId };
  }

  const provider = normalizeProviderId(String(context.provider ?? ""));
  const page = Number.parseInt(String(context.page ?? "1"), 10);
  if (!provider) {
    return null;
  }

  if (action === "list") {
    return {
      action,
      ownerUserId,
      provider,
      page: normalizePage(page),
    };
  }

  if (action === "select") {
    const model = String(context.model ?? "").trim();
    if (!model) {
      return null;
    }
    return {
      action,
      ownerUserId,
      provider,
      page: normalizePage(page),
      model,
    };
  }

  return null;
}

export function buildMattermostAllowedModelRefs(data: ModelsProviderData): Set<string> {
  const refs = new Set<string>();
  for (const provider of data.providers) {
    for (const model of data.byProvider.get(provider) ?? []) {
      refs.add(`${provider}/${model}`);
    }
  }
  return refs;
}

function isMattermostPickerSessionSandboxed(cfg: PlayerOneConfig, agentId: string, sessionKey: string): boolean {
  const normalizedAgent = agentId.trim().toLowerCase() || "main";
  const agentEntry = cfg.agents?.list?.find((entry) => entry.id.trim().toLowerCase() === normalizedAgent);
  const rawMode = (agentEntry?.sandbox?.mode ?? cfg.agents?.defaults?.sandbox?.mode ?? "off").trim();
  if (!rawMode || rawMode === "off" || rawMode === "none" || rawMode === "disabled") {
    return false;
  }
  if (rawMode !== "non-main") {
    return true;
  }
  const mainKey =
    cfg.session?.scope === "global"
      ? "global"
      : `agent:${normalizedAgent}:${(cfg.session?.mainKey ?? "main").trim().toLowerCase() || "main"}`;
  return sessionKey.trim().toLowerCase() !== mainKey;
}

export function canShowAccountInMattermostModelPicker(params: {
  cfg: PlayerOneConfig;
  accountId?: string;
  senderId?: string;
  kind?: string;
  chatType?: string;
  agentId: string;
  sessionKey: string;
}): boolean {
  const key = params.sessionKey.trim().toLowerCase();
  if (
    params.kind !== "direct" ||
    params.chatType !== "direct" ||
    key.includes(":group:") ||
    key.includes(":channel:")
  ) {
    return false;
  }
  return (
    isChannelOwnerSender({
      cfg: params.cfg,
      channel: "mattermost",
      accountId: params.accountId,
      senderId: params.senderId,
    }) && !isMattermostPickerSessionSandboxed(params.cfg, params.agentId, params.sessionKey)
  );
}

export function resolveMattermostModelPickerCurrentModel(params: {
  cfg: PlayerOneConfig;
  route: { agentId: string; sessionKey: string };
  data: ModelsProviderData;
  skipCache?: boolean;
  preserveAccount?: boolean;
}): string | undefined {
  // No default model (no provider connected) and no pin: there is no current model.
  const resolvedDefault = params.data.resolvedDefault;
  const fallback = resolvedDefault
    ? `${resolvedDefault.provider}/${stripMattermostModelProfileSuffix(resolvedDefault.model)}`
    : undefined;
  try {
    const storePath = resolveStorePath(params.cfg.session?.store, {
      agentId: params.route.agentId,
    });
    // Point-read the entry (always fresh from the store DB, so `skipCache` is moot).
    const sessionEntry = SessionStore.get(storePath, params.route.sessionKey);
    const override = resolveStoredModelOverride({
      sessionEntry,
      storePath,
      sessionKey: params.route.sessionKey,
    });
    const strippedOverrideModel = override?.model ? stripMattermostModelProfileSuffix(override.model) : "";
    if (!strippedOverrideModel) {
      return fallback;
    }
    const provider = (override?.provider || resolvedDefault?.provider || "").trim();
    const rawOverrideModel =
      params.preserveAccount === true && override?.source === "session" ? sessionEntry?.modelOverride?.trim() : "";
    const shownModel =
      rawOverrideModel && stripMattermostModelProfileSuffix(rawOverrideModel) === strippedOverrideModel
        ? rawOverrideModel
        : strippedOverrideModel;
    return provider ? `${provider}/${shownModel}` : fallback;
  } catch {
    return fallback;
  }
}

export function renderMattermostModelSummaryView(params: {
  ownerUserId: string;
  currentModel?: string;
  preserveAccount?: boolean;
}): MattermostModelPickerRenderedView {
  return {
    text: [
      formatCurrentModelLine(params.currentModel, params.preserveAccount),
      "",
      "Tap below to browse models, or use:",
      "/oc_model <provider/model> to switch",
      "/oc_model status for details",
    ].join("\n"),
    buttons: [
      [
        buildButton({
          action: "providers",
          ownerUserId: params.ownerUserId,
          text: "Browse providers",
          style: "primary",
        }),
      ],
    ],
  };
}

export function renderMattermostProviderPickerView(params: {
  ownerUserId: string;
  data: ModelsProviderData;
  currentModel?: string;
  preserveAccount?: boolean;
}): MattermostModelPickerRenderedView {
  const currentProvider = splitModelRef(params.currentModel)?.provider;
  const rows = params.data.providers.map((provider) => [
    buildButton({
      action: "list",
      ownerUserId: params.ownerUserId,
      text: `${provider} (${params.data.byProvider.get(provider)?.size ?? 0})`,
      provider,
      page: 1,
      style: provider === currentProvider ? "primary" : "default",
    }),
  ]);

  return {
    text: [formatCurrentModelLine(params.currentModel, params.preserveAccount), "", "Select a provider:"].join("\n"),
    buttons: rows,
  };
}

export function renderMattermostModelsPickerView(params: {
  ownerUserId: string;
  data: ModelsProviderData;
  provider: string;
  page?: number;
  currentModel?: string;
  preserveAccount?: boolean;
}): MattermostModelPickerRenderedView {
  const provider = normalizeProviderId(params.provider);
  const models = getProviderModels(params.data, provider);
  const current = splitModelRef(params.currentModel);

  if (models.length === 0) {
    return {
      text: [
        formatCurrentModelLine(params.currentModel, params.preserveAccount),
        "",
        `Unknown provider: ${provider}`,
      ].join("\n"),
      buttons: [
        [
          buildButton({
            action: "back",
            ownerUserId: params.ownerUserId,
            text: "Back to providers",
          }),
        ],
      ],
    };
  }

  const page = paginateItems(models, params.page);
  const rows: MattermostInteractiveButtonInput[][] = page.items.map((model) => {
    const isCurrent = current?.provider === provider && current.model === model;
    return [
      buildButton({
        action: "select",
        ownerUserId: params.ownerUserId,
        text: isCurrent ? `${model} [current]` : model,
        provider,
        model,
        page: page.page,
        style: isCurrent ? "primary" : "default",
      }),
    ];
  });

  const navRow: MattermostInteractiveButtonInput[] = [];
  if (page.hasPrev) {
    navRow.push(
      buildButton({
        action: "list",
        ownerUserId: params.ownerUserId,
        text: "Prev",
        provider,
        page: page.page - 1,
      }),
    );
  }
  if (page.hasNext) {
    navRow.push(
      buildButton({
        action: "list",
        ownerUserId: params.ownerUserId,
        text: "Next",
        provider,
        page: page.page + 1,
      }),
    );
  }
  if (navRow.length > 0) {
    rows.push(navRow);
  }

  rows.push([
    buildButton({
      action: "back",
      ownerUserId: params.ownerUserId,
      text: "Back to providers",
    }),
  ]);

  return {
    text: [
      `Models (${provider}) - ${page.totalItems} available`,
      formatCurrentModelLine(params.currentModel, params.preserveAccount),
      `Page ${page.page}/${page.totalPages}`,
      "Select a model to switch immediately.",
    ].join("\n"),
    buttons: rows,
  };
}
