/**
 * Structural outbound masking for flow and provider artifact commands.
 *
 * Stored builds, run snapshots, run events, and provider records keep the raw
 * artifact command, arguments, and environment so the runtime can launch and
 * resume runs from storage. Every response leaving the gateway, an agent tool,
 * or a healing prompt passes through these helpers instead:
 *
 * - `command` strings and launch-error text are rendered through the single
 *   shared command masker (`redactCommandText`);
 * - `cwd` is preserved;
 * - `env` is omitted from every outbound artifact object and `artifact_*` event;
 * - `args` is omitted from outbound provider artifacts and provider run commands;
 * - `args` on flow builds, run snapshots, and `artifact_*` events keeps only a
 *   strict allowlist (plain script paths, bare long boolean flags, and exact
 *   Vault or env-var placeholders) and replaces every other argument with
 *   `[masked]`.
 */

import { redactCommandText } from "../../infra/redact-command-text.js";

const MASKED_ARG = "[masked]";

const VAULT_REFERENCE_EXACT =
  /^vault:(?:\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

const ENV_VAR_PLACEHOLDER_EXACT = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})$/u;

/** Bare double-dash lowercase boolean flags only; never single-dash or value-carrying flags. */
const BARE_LONG_FLAG = /^--[a-z]{2,20}(?:-[a-z]{1,20}){0,3}$/u;

const BARE_LONG_FLAG_MAX_LENGTH = 36;

const SCRIPT_PATH_EXTENSION = /\.(?:mjs|cjs|js|mts|cts|ts|py|sh)$/u;

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function maskCommandString(text: string): string {
  if (!text) {
    return text;
  }
  return redactCommandText(text).text;
}

/** Mask command-like text (such as launch errors or fallback flow paths) for outbound responses. */
export function maskCommandTextForResponse(text: string): string {
  return maskCommandString(text);
}

function isPlainScriptPath(arg: string): boolean {
  if (!arg || arg.startsWith("-") || arg.includes("://") || !SCRIPT_PATH_EXTENSION.test(arg)) {
    return false;
  }
  const withoutDrive = arg.replace(/^[A-Za-z]:\\/u, "");
  if (withoutDrive.includes(":")) {
    return false;
  }
  const body = withoutDrive.replace(/^\//u, "");
  if (!body) {
    return false;
  }
  const segments = body.split(/[/\\]/u);
  const lastSegment = segments.at(-1);
  if (
    !lastSegment ||
    lastSegment.startsWith(".") ||
    segments.some((segment) => !segment || segment === ".." || !SAFE_PATH_SEGMENT.test(segment))
  ) {
    return false;
  }
  return redactCommandText(arg).text === arg;
}

function isAllowedFlowArg(arg: string): boolean {
  if (VAULT_REFERENCE_EXACT.test(arg) || ENV_VAR_PLACEHOLDER_EXACT.test(arg)) {
    return true;
  }
  if (arg.length <= BARE_LONG_FLAG_MAX_LENGTH && BARE_LONG_FLAG.test(arg)) {
    return true;
  }
  return isPlainScriptPath(arg);
}

function maskFlowCommandArgs(args: readonly unknown[]): string[] {
  return args.map((item) => (typeof item === "string" && isAllowedFlowArg(item) ? item : MASKED_ARG));
}

function maskArtifactObject<T>(artifact: T, options: { omitArgs: boolean }): T {
  if (!isPlainObject(artifact)) {
    return artifact;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(artifact)) {
    if (key === "env") {
      continue;
    }
    if (key === "args" && options.omitArgs) {
      continue;
    }
    if (key === "command" && typeof value === "string") {
      out[key] = maskCommandString(value);
      continue;
    }
    if (key === "args" && value !== undefined) {
      out[key] = Array.isArray(value) ? maskFlowCommandArgs(value) : MASKED_ARG;
      continue;
    }
    out[key] = value;
  }
  return out as T;
}

/**
 * Return a shallow copy of a flow artifact-like object (`command`, `args`,
 * `env`, ...) with `command` passed through `redactCommandText`, non-allowlisted
 * `args` replaced with `[masked]`, and `env` omitted.
 */
export function maskFlowArtifactForResponse<T>(artifact: T): T {
  return maskArtifactObject(artifact, { omitArgs: false });
}

/** Mask a flow build's `artifact` for outbound responses. */
export function maskFlowBuildForResponse<T>(build: T): T {
  if (!isPlainObject(build) || build.artifact === undefined) {
    return build;
  }
  return {
    ...build,
    artifact: maskFlowArtifactForResponse(build.artifact),
  } as T;
}

/** Mask a flow run's `artifactSnapshot` (and fallback `flowPath`) for outbound responses. */
export function maskFlowRunForResponse<T>(run: T): T {
  if (!isPlainObject(run)) {
    return run;
  }
  const hasSnapshot = run.artifactSnapshot !== undefined;
  const rawFlowPath = typeof run.flowPath === "string" ? run.flowPath : null;
  const maskedFlowPath = rawFlowPath !== null ? maskCommandString(rawFlowPath) : null;
  const flowPathChanged = rawFlowPath !== null && maskedFlowPath !== rawFlowPath;
  if (!hasSnapshot && !flowPathChanged) {
    return run;
  }
  return {
    ...run,
    ...(hasSnapshot ? { artifactSnapshot: maskFlowArtifactForResponse(run.artifactSnapshot) } : {}),
    ...(flowPathChanged ? { flowPath: maskedFlowPath } : {}),
  } as T;
}

/** Mask artifact command fields carried on `artifact_*` and launch-failure healing events. */
export function maskFlowEventForResponse<T>(event: T): T {
  if (!isPlainObject(event) || typeof event.kind !== "string" || !isPlainObject(event.payload)) {
    return event;
  }
  const payload = event.payload;
  if (event.kind === "healing_requested" || event.kind === "healing_unavailable") {
    const rawError = typeof payload.error === "string" ? payload.error : null;
    const maskedError = rawError !== null ? maskCommandString(rawError) : null;
    const errorChanged = rawError !== null && maskedError !== rawError;
    const nested = isPlainObject(payload.payload) ? payload.payload : null;
    const rawNestedError = nested && typeof nested.error === "string" ? nested.error : null;
    const maskedNestedError = rawNestedError !== null ? maskCommandString(rawNestedError) : null;
    const nestedChanged = rawNestedError !== null && maskedNestedError !== rawNestedError;
    if (!errorChanged && !nestedChanged) {
      return event;
    }
    return {
      ...event,
      payload: {
        ...payload,
        ...(errorChanged ? { error: maskedError } : {}),
        ...(nestedChanged && nested ? { payload: { ...nested, error: maskedNestedError } } : {}),
      },
    } as T;
  }
  if (!event.kind.startsWith("artifact_")) {
    return event;
  }
  const hasCommand = typeof payload.command === "string";
  const hasArgs = Object.hasOwn(payload, "args") && payload.args !== undefined;
  const hasEnv = Object.hasOwn(payload, "env");
  const hasArtifact = isPlainObject(payload.artifact);
  const rawError = typeof payload.error === "string" ? payload.error : null;
  const maskedError = rawError !== null ? maskCommandString(rawError) : null;
  const errorChanged = rawError !== null && maskedError !== rawError;
  if (!hasCommand && !hasArgs && !hasEnv && !hasArtifact && !errorChanged) {
    return event;
  }
  const maskedPayload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "env") {
      continue;
    }
    if (key === "command" && typeof value === "string") {
      maskedPayload[key] = maskCommandString(value);
      continue;
    }
    if (key === "args" && value !== undefined) {
      maskedPayload[key] = Array.isArray(value) ? maskFlowCommandArgs(value) : MASKED_ARG;
      continue;
    }
    if (key === "artifact" && isPlainObject(value)) {
      maskedPayload[key] = maskFlowArtifactForResponse(value);
      continue;
    }
    if (key === "error" && errorChanged) {
      maskedPayload[key] = maskedError;
      continue;
    }
    maskedPayload[key] = value;
  }
  return {
    ...event,
    payload: maskedPayload,
  } as T;
}

/** Mask runs and events in a `getRunTree` payload while preserving other shapes. */
export function maskFlowRunTreeForResponse<T>(tree: T): T {
  if (!isPlainObject(tree)) {
    return tree;
  }
  const hasRuns = Array.isArray(tree.runs);
  const hasEvents = Array.isArray(tree.events);
  if (!hasRuns && !hasEvents) {
    return tree;
  }
  return {
    ...tree,
    ...(hasRuns ? { runs: (tree.runs as unknown[]).map(maskFlowRunForResponse) } : {}),
    ...(hasEvents ? { events: (tree.events as unknown[]).map(maskFlowEventForResponse) } : {}),
  } as T;
}

/** Mask a flow provider's `artifact` and `manifest.artifact` (omitting `args` and `env`) for outbound responses. */
export function maskFlowProviderForResponse<T>(provider: T): T {
  if (!isPlainObject(provider)) {
    return provider;
  }
  const hasArtifact = provider.artifact !== undefined;
  const manifest = isPlainObject(provider.manifest) ? provider.manifest : null;
  const hasManifestArtifact = Boolean(manifest && manifest.artifact !== undefined);
  if (!hasArtifact && !hasManifestArtifact) {
    return provider;
  }
  return {
    ...provider,
    ...(hasArtifact ? { artifact: maskArtifactObject(provider.artifact, { omitArgs: true }) } : {}),
    ...(hasManifestArtifact && manifest
      ? {
          manifest: {
            ...manifest,
            artifact: maskArtifactObject(manifest.artifact, { omitArgs: true }),
          },
        }
      : {}),
  } as T;
}

/** Mask a flow trigger subscription's `lastError` for outbound responses. */
export function maskFlowTriggerForResponse<T>(trigger: T): T {
  if (!isPlainObject(trigger) || typeof trigger.lastError !== "string") {
    return trigger;
  }
  const maskedLastError = maskCommandString(trigger.lastError);
  if (maskedLastError === trigger.lastError) {
    return trigger;
  }
  return {
    ...trigger,
    lastError: maskedLastError,
  } as T;
}

/** Mask a flow provider run's `command` object (omitting `args` and `env`) and launch error for outbound responses. */
export function maskFlowProviderRunForResponse<T>(run: T): T {
  if (!isPlainObject(run)) {
    return run;
  }
  const hasCommand = run.command !== undefined;
  const rawLastError = typeof run.lastError === "string" ? run.lastError : null;
  const maskedLastError = rawLastError !== null ? maskCommandString(rawLastError) : null;
  const lastErrorChanged = rawLastError !== null && maskedLastError !== rawLastError;
  if (!hasCommand && !lastErrorChanged) {
    return run;
  }
  return {
    ...run,
    ...(hasCommand ? { command: maskArtifactObject(run.command, { omitArgs: true }) } : {}),
    ...(lastErrorChanged ? { lastError: maskedLastError } : {}),
  } as T;
}
