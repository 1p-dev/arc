import { deviceNameKey, resolveShownDeviceName } from "./device-name.js";

export type NodeMatchCandidate = {
  nodeId: string;
  displayName?: string;
  /** The device's name on this instance, when it has one; it wins over `displayName` (`shared/device-name.ts`). */
  label?: string;
  remoteIp?: string;
  connected?: boolean;
};

function listKnownNodes(nodes: NodeMatchCandidate[]): string {
  return nodes
    .map((n) => resolveShownDeviceName(n) || n.remoteIp || n.nodeId)
    .filter(Boolean)
    .join(", ");
}

/**
 * The nodes a query names: by id, remote ip, id prefix, or the name every
 * surface shows for it.
 *
 * The shown name and never the machine's own name behind a label: a second
 * `Brave on Windows` is shown as `Brave on Windows (2)`, and the machine name
 * it still reports would otherwise reach it under the first one's name.
 */
export function resolveNodeMatches<TNode extends NodeMatchCandidate>(nodes: TNode[], query: string): TNode[] {
  const q = query.trim();
  if (!q) {
    return [];
  }

  const qKey = deviceNameKey(q);
  return nodes.filter((n) => {
    if (n.nodeId === q) {
      return true;
    }
    if (typeof n.remoteIp === "string" && n.remoteIp === q) {
      return true;
    }
    const name = resolveShownDeviceName(n);
    if (name && deviceNameKey(name) === qKey) {
      return true;
    }
    if (q.length >= 6 && n.nodeId.startsWith(q)) {
      return true;
    }
    return false;
  });
}

export function resolveNodeIdFromCandidates(nodes: NodeMatchCandidate[], query: string): string {
  const q = query.trim();
  if (!q) {
    throw new Error("node required");
  }

  const rawMatches = resolveNodeMatches(nodes, q);
  if (rawMatches.length === 1) {
    return rawMatches[0]?.nodeId ?? "";
  }
  if (rawMatches.length === 0) {
    const known = listKnownNodes(nodes);
    throw new Error(`unknown node: ${q}${known ? ` (known: ${known})` : ""}`);
  }

  // Re-pair/reinstall flows can leave multiple nodes with the same display name.
  // Prefer a unique connected match when available.
  const connectedMatches = rawMatches.filter((match) => match.connected === true);
  const matches = connectedMatches.length > 0 ? connectedMatches : rawMatches;
  if (matches.length === 1) {
    return matches[0]?.nodeId ?? "";
  }

  throw new Error(
    `ambiguous node: ${q} (matches: ${matches.map((n) => resolveShownDeviceName(n) || n.remoteIp || n.nodeId).join(", ")})`,
  );
}
