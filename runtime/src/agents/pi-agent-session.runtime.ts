import { setDefaultStreamFn } from "@earendil-works/pi-agent-core";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@earendil-works/pi-coding-agent/core/sdk";
import { resetApiProviders, streamSimple } from "./pi-api-registry.js";

type PiSessionSdk = typeof import("@earendil-works/pi-coding-agent/core/sdk");

let sdkPromise: Promise<PiSessionSdk> | undefined;

function loadPiSessionSdk(): Promise<PiSessionSdk> {
  sdkPromise ??= import("@earendil-works/pi-coding-agent/core/sdk");
  return sdkPromise;
}

/**
 * Load Pi's patched headless SDK only when an embedded turn needs a session.
 * Catalogue construction and runtime boot must not evaluate the session or TUI graph.
 */
export async function createHeadlessAgentSession(
  options: CreateAgentSessionOptions,
): Promise<CreateAgentSessionResult> {
  const { createHeadlessAgentSession: createPiHeadlessAgentSession } = await loadPiSessionSdk();
  // The stock SDK installs a lazy compat fallback when its module evaluates.
  // Player One owns the live API registry, including low-level Agents created by extensions.
  setDefaultStreamFn(streamSimple);
  return createPiHeadlessAgentSession({ ...options, apiProviderReset: resetApiProviders });
}
