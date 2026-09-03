import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { SecretResolverWarning, SecretResolverWarningCode } from "./runtime-shared.js";

/**
 * Credential degradation: the secrets runtime activated a snapshot in which
 * one or more configured consumers had to be disabled because their
 * credential could not be resolved (a vault item that is unavailable, a
 * channel or provider secret that does not resolve, and so on).
 *
 * Before this existed (issue #442, 2026-08-19) the only trace was one log line
 * per consumer and a `degraded` flag on the health RPC. The operator found out
 * when their bots stopped answering. The event is the single place the
 * runtime announces "this consumer is configured and cannot start", so the
 * delivery layers (a durable main-session entry runtime-side, an operator
 * notification plugin-side) subscribe here instead of each re-deriving the
 * condition from warnings.
 *
 * Subscribers live on a globalThis singleton so the plugin-sdk subpath entry
 * shares the registry with the runtime chunks (same pattern as the resource
 * monitor). Subscriber errors are isolated; a throwing subscriber cannot
 * break secrets activation.
 */

export const CREDENTIAL_DEGRADATION_CODES: ReadonlySet<SecretResolverWarningCode> = new Set<
  SecretResolverWarningCode
>([
  "CHANNEL_SECRET_UNRESOLVED_DISABLED",
  "MODEL_PROVIDER_SECRET_UNRESOLVED_DISABLED",
  "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
  "WEB_SEARCH_KEY_UNRESOLVED_NO_FALLBACK",
  "WEB_FETCH_FIRECRAWL_KEY_UNRESOLVED_NO_FALLBACK",
  "SECRET_UNRESOLVED_DISABLED",
]);

export function isCredentialDegradationWarning(warning: SecretResolverWarning): boolean {
  return CREDENTIAL_DEGRADATION_CODES.has(warning.code);
}

export interface DegradedCredentialConsumer {
  /** Config path of the consumer, e.g. `channels.telegram.accounts.main.botToken`. */
  path: string;
  code: SecretResolverWarningCode;
  message: string;
}

export interface CredentialDegradationEvent {
  /** Which activation produced it. */
  reason: "startup" | "reload";
  atMs: number;
  /** Consumers newly disabled by this activation (never empty). */
  consumers: DegradedCredentialConsumer[];
}

type Subscriber = (event: CredentialDegradationEvent) => void;

const log = createSubsystemLogger("secrets");

const STATE_KEY = Symbol.for("openclaw.credentialDegradationState");

const sharedState = resolveGlobalSingleton(STATE_KEY, () => ({
  subscribers: new Set<Subscriber>(),
  /** Paths reported by the previous activation, so a reload only announces new damage. */
  lastDegradedPaths: new Set<string>(),
  /**
   * The startup activation's event, retained because it fires before the
   * delivery layers exist (notices are wired and plugins load later in boot).
   * Cleared by a startup activation that found nothing degraded.
   */
  startupEvent: null as CredentialDegradationEvent | null,
}));

/**
 * Subscribe to credential degradation events. Returns an unsubscribe function.
 * With `replayStartup`, a retained startup event is delivered to the new
 * subscriber immediately, so a late subscriber still learns what this boot
 * could not start.
 */
export function onCredentialDegradation(
  cb: Subscriber,
  opts?: { replayStartup?: boolean },
): () => void {
  sharedState.subscribers.add(cb);
  if (opts?.replayStartup && sharedState.startupEvent) {
    try {
      cb(sharedState.startupEvent);
    } catch (err) {
      log.warn(`credential degradation subscriber failed on replay: ${String(err)}`);
    }
  }
  return () => {
    sharedState.subscribers.delete(cb);
  };
}

/** The startup activation's retained event, if this boot came up degraded. */
export function getStartupCredentialDegradation(): CredentialDegradationEvent | null {
  return sharedState.startupEvent;
}

/**
 * Decide what a fresh activation has to announce. Startup announces every
 * degraded consumer, because the process (and every in-memory subscriber) is
 * new. A reload announces only consumers that were not already degraded by
 * the previous activation, so a steady broken state does not re-page the
 * operator on every config touch; it starts announcing again once the
 * consumer has recovered in between. Returns null when there is nothing new.
 */
export function collectCredentialDegradation(params: {
  warnings: readonly SecretResolverWarning[];
  reason: "startup" | "reload";
  atMs: number;
}): CredentialDegradationEvent | null {
  const degraded = params.warnings.filter(isCredentialDegradationWarning);
  const currentPaths = new Set(degraded.map((warning) => warning.path));
  const previous = sharedState.lastDegradedPaths;
  const fresh =
    params.reason === "startup"
      ? degraded
      : degraded.filter((warning) => !previous.has(warning.path));
  sharedState.lastDegradedPaths = currentPaths;
  const seen = new Set<string>();
  const consumers: DegradedCredentialConsumer[] = [];
  for (const warning of fresh) {
    if (seen.has(warning.path)) continue;
    seen.add(warning.path);
    consumers.push({ path: warning.path, code: warning.code, message: warning.message });
  }
  const event =
    consumers.length > 0 ? { reason: params.reason, atMs: params.atMs, consumers } : null;
  if (params.reason === "startup") {
    sharedState.startupEvent = event;
  }
  return event;
}

export function emitCredentialDegradation(event: CredentialDegradationEvent): void {
  for (const subscriber of sharedState.subscribers) {
    try {
      subscriber(event);
    } catch (err) {
      log.warn(`credential degradation subscriber failed: ${String(err)}`);
    }
  }
}

/** Test hook: forget the previous activation's paths and subscribers. */
export function resetCredentialDegradationStateForTest(): void {
  sharedState.subscribers.clear();
  sharedState.lastDegradedPaths.clear();
  sharedState.startupEvent = null;
}
