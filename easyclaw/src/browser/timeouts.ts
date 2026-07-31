export const DEFAULT_BROWSER_OPERATION_TIMEOUT_MS = 60_000;
export const BROWSER_TRANSPORT_TIMEOUT_SLACK_MS = 5_000;
export const DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS =
  DEFAULT_BROWSER_OPERATION_TIMEOUT_MS + BROWSER_TRANSPORT_TIMEOUT_SLACK_MS;

export function resolveBrowserOperationTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_BROWSER_OPERATION_TIMEOUT_MS;
  }
  return Math.max(1, Math.floor(timeoutMs));
}

export function resolveBrowserTransportTimeoutMs(operationTimeoutMs?: number): number {
  return Math.max(
    DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
    resolveBrowserOperationTimeoutMs(operationTimeoutMs) + BROWSER_TRANSPORT_TIMEOUT_SLACK_MS,
  );
}
