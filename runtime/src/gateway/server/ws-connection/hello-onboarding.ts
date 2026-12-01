import { checkOnboardStatus } from "../../../agents/auth-profiles/onboard-status.js";
import { resolvePlayerOneStateDir } from "../../../canon/paths.js";
import { roleScopesAllow } from "../../../shared/operator-scope-compat.js";
import { WRITE_SCOPE } from "../../method-scopes.js";
import type { Snapshot } from "../../protocol/index.js";
import { isOnboardingCompleted } from "../../server-methods/platform-status.js";

export type HelloOnboardingSnapshot = NonNullable<Snapshot["onboarding"]>;

export interface HelloOnboardingDeps {
  hasCredentials?: () => boolean;
  isOnboarded?: () => boolean;
}

/**
 * Resolve the onboarding readiness flags carried on `hello-ok.snapshot.onboarding`.
 *
 * Scoped strictly to operator connections that already hold the same WRITE scope
 * required by `onboard.status` and `onboarding.status`: nodes, sandboxed Arc app
 * sockets, local-runtime capability sockets, and read-only operators receive no
 * onboarding block. Any projection failure omits the field rather than failing
 * the WebSocket handshake so the UI falls back to the RPCs.
 */
export function resolveHelloOnboardingSnapshot(
  params: {
    role: string;
    scopes: readonly string[];
    isAppSession: boolean;
    isLocalRuntimeCapability: boolean;
  },
  deps: HelloOnboardingDeps = {},
): HelloOnboardingSnapshot | undefined {
  if (params.isLocalRuntimeCapability || params.isAppSession || params.role !== "operator") {
    return undefined;
  }
  if (!roleScopesAllow({ role: params.role, requestedScopes: [WRITE_SCOPE], allowedScopes: params.scopes })) {
    return undefined;
  }
  try {
    const readHasCredentials =
      deps.hasCredentials ?? (() => checkOnboardStatus(resolvePlayerOneStateDir()).hasCredentials); // secret-scan-ok: boolean readiness reader
    const readIsOnboarded = deps.isOnboarded ?? isOnboardingCompleted;
    return {
      hasCredentials: Boolean(readHasCredentials()), // secret-scan-ok: boolean readiness flag
      onboarded: Boolean(readIsOnboarded()),
    };
  } catch {
    return undefined;
  }
}
