/**
 * What an open session's adapter has said about it: its config options (model, effort, mode and the rest) and its
 * modes, from the `session/new`, `load` or `resume` answer and every `config_option_update` and `current_mode_update`
 * since. Read for its models (the manager's model check) and its effort, and to find an option's id by its ACP
 * category. Pure.
 */

import { HARNESS_EFFORT_CATEGORY } from "../../canon/harnesses/index.js";

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** One config option; `names` its values' own names, where the adapter gives them (agy's "Gemini 3.8 Flash"). */
export type HarnessConfigOption = {
  id: string;
  category?: string;
  currentValue?: string;
  values: string[];
  names?: Record<string, string>;
};

export type HarnessSessionState = {
  configOptions: HarnessConfigOption[];
  currentModeId?: string;
  /** The older `models` field some adapters still send beside or instead of a model config option. */
  legacyModels?: { current?: string; available: string[] };
};

/** A name the adapter gives a value: one line of plain text, at most 80 long, else none. */
function displayName(value: unknown): string | undefined {
  const name = text(value);
  return name && name.length <= 80 && !/[\p{Cc}]/u.test(name) ? name : undefined;
}

function optionValues(options: unknown): string[] {
  if (!Array.isArray(options)) {
    return [];
  }
  return options.flatMap((entry: unknown) => {
    if (!isFields(entry)) {
      return [];
    }
    // A grouped select lists its values inside each group.
    if (Array.isArray(entry.options)) {
      return optionValues(entry.options);
    }
    const value = text(entry.value);
    return value ? [value] : [];
  });
}

/** Each value's own name, for a select whose entries give one. */
function optionNames(options: unknown): Record<string, string> {
  if (!Array.isArray(options)) {
    return {};
  }
  return Object.fromEntries(
    options.flatMap((entry: unknown) => {
      if (!isFields(entry)) {
        return [];
      }
      if (Array.isArray(entry.options)) {
        return Object.entries(optionNames(entry.options));
      }
      const value = text(entry.value);
      const name = displayName(entry.name);
      return value && name ? [[value, name] as const] : [];
    }),
  );
}

export function readConfigOptions(value: unknown): HarnessConfigOption[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((entry: unknown) => {
    const id = isFields(entry) ? text(entry.id) : undefined;
    if (!id || !isFields(entry)) {
      return [];
    }
    const category = text(entry.category);
    const currentValue = text(entry.currentValue);
    const names = optionNames(entry.options);
    return [
      {
        id,
        ...(category ? { category } : {}),
        ...(currentValue ? { currentValue } : {}),
        values: optionValues(entry.options),
        ...(Object.keys(names).length > 0 ? { names } : {}),
      },
    ];
  });
}

/** The state an open, load or resume answer states. */
export function sessionStateFromAnswer(answer: unknown): HarnessSessionState {
  const fields = isFields(answer) ? answer : {};
  const modes = isFields(fields.modes) ? fields.modes : undefined;
  const models = isFields(fields.models) ? fields.models : undefined;
  const legacyAvailable = Array.isArray(models?.availableModels)
    ? models.availableModels.flatMap((model: unknown) => {
        const id = isFields(model) ? text(model.modelId) : undefined;
        return id ? [id] : [];
      })
    : [];
  const currentModeId = text(modes?.currentModeId);
  const currentModel = text(models?.currentModelId);
  return {
    configOptions: readConfigOptions(fields.configOptions) ?? [],
    ...(currentModeId ? { currentModeId } : {}),
    ...(models
      ? { legacyModels: { ...(currentModel ? { current: currentModel } : {}), available: legacyAvailable } }
      : {}),
  };
}

/** The state after a `session/update` the session heard, or the same state when the update changes none of it. */
export function sessionStateAfterUpdate(state: HarnessSessionState, update: unknown): HarnessSessionState {
  if (!isFields(update)) {
    return state;
  }
  if (update.sessionUpdate === "config_option_update") {
    const configOptions = readConfigOptions(update.configOptions);
    return configOptions ? { ...state, configOptions } : state;
  }
  if (update.sessionUpdate === "current_mode_update") {
    const currentModeId = text(update.currentModeId);
    return currentModeId ? { ...state, currentModeId } : state;
  }
  return state;
}

/** The option a key names: by its id, or by its ACP category (`model`, `thought_level`). */
export function findConfigOption(state: HarnessSessionState, key: string): HarnessConfigOption | undefined {
  return state.configOptions.find((option) => option.id === key) ?? state.configOptions.find((o) => o.category === key);
}

/**
 * The models the session offers and the one it runs now, by the harness's own ids, and the names it gives them where
 * it gives any.
 */
export function sessionModels(state: HarnessSessionState): {
  available: string[];
  current?: string;
  names?: Record<string, string>;
} {
  const option = findConfigOption(state, "model");
  if (option) {
    return {
      available: option.values,
      ...(option.currentValue ? { current: option.currentValue } : {}),
      ...(option.names ? { names: option.names } : {}),
    };
  }
  return state.legacyModels ?? { available: [] };
}

/** The value an effort option offers for the harness's own choice, which names no level (Claude Code's and OpenCode's). */
const EFFORT_DEFAULT_VALUE = "default";

/**
 * The effort levels the session offers for its model now and the one it runs at, by the harness's own names, without
 * its `default` (no level). Undefined until the session lists its options; none offered when it lists no effort option.
 */
export function sessionEfforts(state: HarnessSessionState): { available: string[]; current?: string } | undefined {
  const option = findConfigOption(state, HARNESS_EFFORT_CATEGORY);
  if (!option) {
    return state.configOptions.length > 0 ? { available: [] } : undefined;
  }
  const current = option.currentValue && option.currentValue !== EFFORT_DEFAULT_VALUE ? option.currentValue : undefined;
  return {
    available: option.values.filter((value) => value !== EFFORT_DEFAULT_VALUE),
    ...(current ? { current } : {}),
  };
}
