import { resolveShownDeviceName } from "./device-name.js";
import type { NodeListNode } from "./node-list-types.js";

/**
 * What a no-node refusal tells the agent about the computers that are paired
 * but not here.
 *
 * A desktop action that fails because nothing is attached used to end in a bare
 * "no attached node", which the agent cannot pass on: it does not know whether
 * the user has ever paired a computer, which one, or how long ago it went. So
 * it either guesses or spends a turn on `oc_nodes status` learning what the
 * gateway already knew when it refused. This puts the answer in the refusal.
 *
 * The time is the disconnect the gateway watched happen when it has one
 * (`gateway/node-last-disconnect.ts`), and "last seen" from the pairing stamps
 * when it does not -- those are written when a computer ARRIVES, so calling
 * them a disconnect time would age a machine that dropped a minute ago by
 * however long it had been connected.
 */

/** A minute of UTC, unambiguous wherever the reader is. */
export function formatNodeSeenAt(ms: number | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return undefined;
  }
  return `${new Date(ms).toISOString().slice(0, 16)}Z`;
}

/** `host.example.com is paired but disconnected since 2026-09-07T00:31Z`. */
export function describeOfflineNode(node: NodeListNode): string {
  const name = resolveShownDeviceName(node) || node.nodeId;
  const disconnectedAt = formatNodeSeenAt(node.disconnectedAtMs);
  if (disconnectedAt) {
    return `${name} is paired but disconnected since ${disconnectedAt}`;
  }
  const lastSeen = formatNodeSeenAt(node.lastSeenMs);
  return lastSeen ? `${name} is paired but disconnected, last seen ${lastSeen}` : `${name} is paired but disconnected`;
}

/**
 * The sentence a no-node refusal ends with, or "" when every paired computer is
 * connected and the refusal has some other cause.
 *
 * "Ask the user" and not "wait and retry": the computer comes back when a
 * person opens the app, so a retry loop cannot make that happen and only burns
 * turns while the user is not being told.
 */
export function describeOfflineNodes(nodes: readonly NodeListNode[]): string {
  const offline = nodes.filter((node) => node.connected !== true);
  if (offline.length === 0) {
    return "";
  }
  const ordered = [...offline].toSorted((a, b) => {
    const left = a.disconnectedAtMs ?? a.lastSeenMs ?? 0;
    const right = b.disconnectedAtMs ?? b.lastSeenMs ?? 0;
    return right - left || (resolveShownDeviceName(a) ?? a.nodeId).localeCompare(resolveShownDeviceName(b) ?? b.nodeId);
  });
  return `${ordered.map(describeOfflineNode).join("; ")}. Ask the user to open Sidekick on it rather than retrying.`;
}
