import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import type { SessionEntry } from "../config/sessions.js";

function stripProfileSuffix(value: string): string {
  const bare = splitTrailingAuthProfile(value).model.trim();
  if (!bare.includes("@")) {
    return bare;
  }
  // Also handle profile ids containing `/` (and optionally `@`) where `lastIndexOf("/")` lands inside the profile suffix.
  let cursor = bare.startsWith("@") ? 1 : 0;
  while (cursor < bare.length) {
    const at = bare.indexOf("@", cursor);
    if (at <= 0 || at >= bare.length - 1) {
      break;
    }
    if (bare[at - 1] === "/") {
      const nextSlash = bare.indexOf("/", at + 1);
      if (nextSlash > at + 1 && !bare.slice(at + 1, nextSlash).includes(":")) {
        cursor = nextSlash + 1;
        continue;
      }
    }
    if (/^\d{8}(?:@|$)/.test(bare.slice(at + 1))) {
      cursor = at + 9;
      continue;
    }
    const before = bare.slice(0, at).trim();
    if (before && !before.endsWith("/")) {
      return before;
    }
    break;
  }
  return bare;
}

/**
 * Strips any trailing `@<profileId>` selector from a display model reference while keeping
 * `@YYYYMMDD` model version suffixes, leading `@scope/` model segments, and trailing brackets.
 */
export function stripTrailingProfileFromModelRef(raw: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || !trimmed.includes("@")) {
    return trimmed;
  }
  const parsed = splitTrailingThinkingLevel(trimmed);
  const bracket = parsed.ref !== trimmed ? trimmed.slice(parsed.ref.length).trim() : "";
  if (
    bracket.slice(1, -1).trim().length > 0 &&
    parsed.invalidThinking === undefined &&
    parsed.invalidHarness === undefined
  ) {
    const strippedBase = stripProfileSuffix(parsed.ref);
    if (strippedBase !== parsed.ref) {
      return `${strippedBase}${bracket}`;
    }
  }
  return stripProfileSuffix(trimmed);
}

export function formatProviderModelRef(providerRaw: string, modelRaw: string): string {
  const provider = (providerRaw ?? "").trim();
  const model = stripTrailingProfileFromModelRef(modelRaw ?? "");
  if (!provider) {
    return model;
  }
  if (!model) {
    return provider;
  }
  const prefix = `${provider}/`;
  if (model.toLowerCase().startsWith(prefix.toLowerCase())) {
    const normalizedModel = model.slice(prefix.length).trim();
    if (normalizedModel) {
      return `${provider}/${normalizedModel}`;
    }
  }
  return `${provider}/${model}`;
}

type ModelRef = {
  provider: string;
  model: string;
  label: string;
};

function normalizeModelWithinProvider(provider: string, modelRaw: string): string {
  const model = (modelRaw ?? "").trim();
  if (!provider || !model) {
    return model;
  }
  const prefix = `${provider}/`;
  if (model.toLowerCase().startsWith(prefix.toLowerCase())) {
    const withoutPrefix = model.slice(prefix.length).trim();
    if (withoutPrefix) {
      return withoutPrefix;
    }
  }
  return model;
}

function normalizeModelRef(rawModel: string, fallbackProvider: string, parseEmbeddedProvider = false): ModelRef {
  const trimmed = stripTrailingProfileFromModelRef(rawModel ?? "");
  const slashIndex = parseEmbeddedProvider ? trimmed.indexOf("/") : -1;
  if (slashIndex > 0) {
    const provider = trimmed.slice(0, slashIndex).trim();
    const model = trimmed.slice(slashIndex + 1).trim();
    if (provider && model) {
      return {
        provider,
        model,
        label: `${provider}/${model}`,
      };
    }
  }
  const provider = (fallbackProvider ?? "").trim();
  const dedupedModel = normalizeModelWithinProvider(provider, trimmed);
  return {
    provider,
    model: dedupedModel || trimmed,
    label: provider ? formatProviderModelRef(provider, dedupedModel || trimmed) : trimmed,
  };
}

export function resolveSelectedAndActiveModel(params: {
  selectedProvider: string;
  selectedModel: string;
  sessionEntry?: Pick<SessionEntry, "modelProvider" | "model">;
}): {
  selected: ModelRef;
  active: ModelRef;
  activeDiffers: boolean;
} {
  const selected = normalizeModelRef(params.selectedModel, params.selectedProvider);
  const runtimeModel = params.sessionEntry?.model?.trim();
  const runtimeProvider = params.sessionEntry?.modelProvider?.trim();

  const active = runtimeModel
    ? normalizeModelRef(runtimeModel, runtimeProvider || selected.provider, !runtimeProvider)
    : selected;
  const activeDiffers = active.provider !== selected.provider || active.model !== selected.model;

  return {
    selected,
    active,
    activeDiffers,
  };
}
