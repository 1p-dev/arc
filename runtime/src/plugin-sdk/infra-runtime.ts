// Public runtime/transport helpers for plugins that need shared infra behavior.

export * from "../infra/backoff.js";
export { waitForPublishedBootWindowToClear, type BootWindowWait } from "../infra/boot-window.js";
export * from "../infra/channel-activity.js";
export * from "../infra/dedupe.js";
export * from "../infra/diagnostic-events.js";
export * from "../infra/diagnostic-flags.js";
export * from "../infra/env.js";
export * from "../infra/errors.js";
export { requireExtensionDependency } from "../infra/extension-dependency.js";
export * from "../infra/exec-approval-command-display.ts";
export * from "../infra/exec-approval-reply.ts";
export * from "../infra/exec-approval-session-target.ts";
export * from "../infra/exec-approvals.ts";
export * from "../infra/fetch.js";
export * from "../infra/file-lock.js";
export * from "../infra/format-time/format-duration.ts";
export * from "../infra/fs-safe.ts";
export * from "../infra/sentry-events.ts";
export * from "../infra/sentry-visibility.ts";
export * from "../infra/home-dir.js";
export * from "../infra/http-body.js";
export * from "../infra/json-files.js";
export * from "../infra/local-file-access.js";
export {
  createManagedTempDir,
  createManagedTempDirSync,
  MANAGED_PLAYER_ONE_TMP_MAX_AGE_MS,
  MANAGED_PLAYER_ONE_TMP_SUBDIRECTORY,
  MANAGED_PLAYER_ONE_TMP_SWEEP_INTERVAL_MS,
  reapStaleManagedTempEntries,
  resolveManagedPlayerOneTmpDir,
  type ManagedTempReapResult,
} from "../infra/managed-temp.js";
export * from "../infra/map-size.js";
export * from "../infra/net/hostname.ts";
export * from "../infra/net/fetch-guard.js";
export * from "../infra/net/proxy-env.js";
export * from "../infra/net/proxy-fetch.js";
export * from "../infra/net/undici-global-dispatcher.js";
export * from "../infra/net/ssrf.js";
export * from "../infra/outbound/identity.js";
export * from "../infra/outbound/send-deps.js";
export * from "../infra/retry.js";
export * from "../infra/retry-policy.js";
export * from "../infra/scp-host.ts";
export * from "../infra/secret-file.js";
export * from "../infra/secure-random.js";
export * from "../infra/system-events.js";
export * from "../infra/system-message.ts";
export * from "../infra/tmp-player-one-dir.js";
export * from "../infra/transport-ready.js";
// Unified inbound-webhook registry (Plan 04): runtime-owned, surfaced to plugins
// for read (webhook.list) + lifecycle (enable/disable, revoke). Deliberately a
// NARROW re-export -- CRUD/reconcile/fire-tracking + the test hook stay internal
// to the runtime and are NOT public plugin-sdk API.
export {
  listEndpoints,
  setEndpointEnabled,
  revokeEndpoint,
  type WebhookEndpoint,
  type WebhookEndpointKind,
  type WebhookEndpointSource,
  type WebhookAuth,
  type WebhookRevokeReason,
  type ListEndpointsOptions,
} from "../infra/webhook-endpoints.js";
export * from "../infra/wsl.ts";
export { createRuntimeOutboundDelegates } from "../channels/plugins/runtime-forwarders.js";
export * from "./ssrf-policy.js";
