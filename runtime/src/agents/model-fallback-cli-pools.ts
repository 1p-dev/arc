/**
 * `claude-cli` and `codex-cli` models run a program on this computer, and that program's own sign-in pays for them,
 * whatever account pool the chat is on. So where the install has a named pool, the walk refuses them. An install with
 * only the Default Pool runs them as before, and so does every command-line backend the operator set up under a name of
 * its own.
 */

import { curatedRowsForProvider, isCuratedHarnessName, listSupersededModels } from "../catalog/curated-models.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { CLI_BACKEND_WITH_POOLS_CODE, type FallbackAttempt } from "./model-fallback.types.js";
import { normalizeProviderId } from "./provider-id.js";
import { installHasNamedPool, isHardPoolFenceId } from "./routing/pools-store.js";

const log = createSubsystemLogger("model-fallback").child("cli-pools");

/** The programs that pay with a sign-in of their own, with that sign-in's name and the providers of their models. */
const OWN_SIGN_IN = {
  "claude-cli": { signIn: "Claude Code's own sign-in", providers: ["anthropic"] },
  "codex-cli": { signIn: "Codex's own sign-in", providers: ["openai", "openai-codex"] },
} as const;
type OwnSignInBackend = keyof typeof OWN_SIGN_IN;

function ownSignInBackend(provider: string): OwnSignInBackend | undefined {
  const id = normalizeProviderId(provider);
  return id === "claude-cli" || id === "codex-cli" ? id : undefined;
}

/** Whether the walk refuses this provider's models in this pool. Read for each candidate: a switch can move the pool. */
export function cliBackendRefusedInPool(provider: string, poolId: string | undefined): boolean {
  return ownSignInBackend(provider) !== undefined && (isHardPoolFenceId(poolId) || installHasNamedPool());
}

/** Whose sign-in pays for this provider's models, in words. */
export function cliBackendPayer(provider: string): string {
  const backend = ownSignInBackend(provider);
  return backend ? OWN_SIGN_IN[backend].signIn : "the program's own sign-in";
}

/** The refusal as its reader sees it: who would have paid and what to pick, or the reason alone for an outsider. */
export function describeCliBackendRefusal(params: { provider: string; model: string; outside: boolean }): string {
  if (params.outside) {
    return "This model isn't used in this chat.";
  }
  return (
    `Arc didn't run ${params.provider}/${params.model}: ${cliBackendPayer(params.provider)} would have paid for it, not an account of the chat's ` +
    `account pool. Pick a model on one of the pool's accounts.`
  );
}

/** What a scheduled run's record says about command-line models it passed over; undefined when there were none. */
export function cliBackendRefusalNote(attempts: readonly FallbackAttempt[] | undefined): string | undefined {
  const refused = (attempts ?? []).filter((attempt) => attempt.code === CLI_BACKEND_WITH_POOLS_CODE);
  const notes = refused.map(({ provider, model }) => describeCliBackendRefusal({ provider, model, outside: false }));
  return notes.length > 0 ? [...new Set(notes)].join(" ") : undefined;
}

/** A refusal nobody at the chat reads, for the operator. */
export type CliBackendRefusal = {
  backend: OwnSignInBackend;
  /** Absent for a turn from outside whose model the catalogue doesn't list: a caller can write any text there. */
  model?: string;
  agentId?: string;
};
export type CliBackendRefusalListener = (refusal: CliBackendRefusal) => void | Promise<void>;

let listener: CliBackendRefusalListener | undefined;

/** Set (or clear) who tells the operator. */
export function setCliBackendRefusalListener(next?: CliBackendRefusalListener): void {
  listener = next;
}

/** Whether the catalogue lists this exact name for the program: never a name that only starts with a listed one. */
function isListedModel(backend: OwnSignInBackend, model: string): boolean {
  const name = model.trim().toLowerCase();
  const providers: readonly string[] = OWN_SIGN_IN[backend].providers;
  return (
    (backend === "claude-cli" && isCuratedHarnessName(backend, name)) ||
    providers.some((provider) => curatedRowsForProvider(provider).some((row) => row.id.toLowerCase() === name)) ||
    listSupersededModels().some((entry) => providers.includes(entry.provider) && entry.id.toLowerCase() === name)
  );
}

/** Report a refusal in a turn that nobody watches or that came from outside. Never throws. */
export function reportCliBackendRefusal(params: {
  provider: string;
  model: string;
  outside: boolean;
  agentId?: string;
}): void {
  const backend = ownSignInBackend(params.provider);
  if (!backend || !listener) {
    return;
  }
  const refusal: CliBackendRefusal = {
    backend,
    ...(!params.outside || isListedModel(backend, params.model) ? { model: params.model } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
  };
  void Promise.resolve()
    .then(() => listener?.(refusal))
    .catch((error: unknown) => log.warn(`evt=cli_backend_refusal_notice_failed error=${String(error)}`));
}
