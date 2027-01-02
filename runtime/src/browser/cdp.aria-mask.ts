import { withTimeout } from "../infra/timeout.js";
import type { CdpSendFn } from "./cdp.helpers.js";
import type { AriaSnapshotNode } from "./cdp.js";
import {
  containsValueDerivedText,
  inspectSecretFieldInPage,
  MASKED_VALUE,
  SECRET_AUTOCOMPLETE_TOKENS,
  SECRET_FIELDS_MAX_REFS,
  type SecretFieldVerdict,
  VALUE_ROLES,
} from "./secret-fields.js";

const ARIA_VALUE_ROLES: ReadonlySet<string> = new Set([...VALUE_ROLES, "textfield"]);
const ARIA_SHADOW_TEXT_ROLES: ReadonlySet<string> = new Set(["statictext", "inlinetextbox"]);
const CDP_PROBE_CONCURRENCY = 8;

const CALL_FUNCTION_DECLARATION = `function(input) { return (${inspectSecretFieldInPage.toString()})(this, input); }`;

/**
 * Fallback masking for a raw ARIA node when the DOM element cannot be probed
 * (Chrome MCP, proxy fallback, or a detached node): masks `value` and any
 * `name` or `description` carrying text derived from that `value`.
 */
export function maskAriaNodeFallback<T extends { role?: string; name?: string; value?: string; description?: string }>(
  node: T,
): T {
  if (!ARIA_VALUE_ROLES.has((node.role ?? "").toLowerCase())) {
    return node;
  }
  const rawVal =
    typeof node.value === "string" && node.value !== "" && node.value !== MASKED_VALUE ? node.value : undefined;
  if (!rawVal) {
    return node;
  }
  const maskName = typeof node.name === "string" && containsValueDerivedText(node.name, rawVal);
  const maskDescription = typeof node.description === "string" && containsValueDerivedText(node.description, rawVal);
  return {
    ...node,
    ...(maskName ? { name: MASKED_VALUE } : {}),
    value: MASKED_VALUE,
    ...(maskDescription ? { description: MASKED_VALUE } : {}),
  };
}

/**
 * Mask shadow-DOM text descendants (`StaticText`, `InlineTextBox`) under a secret
 * input node at `parentIndex` (all immediately following nodes with strictly greater
 * `depth`), because Chromium's AXTree exposes an `<input type="text" autocomplete="one-time-code">`
 * value and `<input type="password">` bullet count inside those descendant nodes.
 */
type AriaNodeLike = { role?: string; name?: string; value?: string; description?: string; depth?: number };

function maskSecretFieldDescendants(nodes: AriaNodeLike[], parentIndex: number): boolean {
  const parentDepth = nodes[parentIndex]?.depth;
  if (typeof parentDepth !== "number") {
    return false;
  }
  let masked = false;
  for (let j = parentIndex + 1; j < nodes.length; j += 1) {
    const child = nodes[j];
    if (typeof child.depth !== "number" || child.depth <= parentDepth) {
      break;
    }
    const role = (child.role ?? "").toLowerCase();
    if (ARIA_SHADOW_TEXT_ROLES.has(role) || (typeof child.value === "string" && child.value !== "")) {
      nodes[j] = {
        ...child,
        ...(typeof child.name === "string" && child.name !== "" ? { name: MASKED_VALUE } : {}),
        ...(typeof child.value === "string" && child.value !== "" ? { value: MASKED_VALUE } : {}),
      };
      masked = true;
    }
  }
  return masked;
}

/**
 * Fallback masking for an array of raw ARIA nodes when DOM probing is unavailable
 * (Chrome MCP or proxy fallback): masks each value-role node and its shadow text descendants.
 */
export function maskAriaNodesFallback<
  T extends { role?: string; name?: string; value?: string; description?: string; depth?: number },
>(nodes: T[]): T[] {
  const out = [...nodes];
  for (let i = 0; i < out.length; i += 1) {
    const node = out[i];
    if (!ARIA_VALUE_ROLES.has((node.role ?? "").toLowerCase())) {
      continue;
    }
    out[i] = maskAriaNodeFallback(node);
    maskSecretFieldDescendants(out, i);
  }
  return out;
}

export type MaskAriaNodesViaCdpOptions = {
  /**
   * CDP isolated-world execution context IDs on `send`. When provided,
   * `DOM.resolveNode` resolves strictly into one of these isolated worlds so
   * `Runtime.callFunctionOn` reads isolated sticky state and leaves zero
   * properties or symbols on main-world `window`.
   */
  executionContextIds?: readonly number[];
  timeoutMs?: number;
  onUnchecked?: () => void;
};

async function resolveNodeObjectId(
  send: CdpSendFn,
  backendNodeId: number,
  executionContextIds?: readonly number[],
): Promise<string | undefined> {
  if (executionContextIds && executionContextIds.length > 0) {
    for (const executionContextId of executionContextIds) {
      try {
        const resolved = (await send("DOM.resolveNode", { backendNodeId, executionContextId })) as {
          object?: { objectId?: string };
        };
        if (resolved?.object?.objectId) {
          return resolved.object.objectId;
        }
      } catch {
        // Node may belong to another frame's isolated world; try remaining contexts.
      }
    }
    return undefined;
  }
  const resolved = (await send("DOM.resolveNode", { backendNodeId })) as {
    object?: { objectId?: string };
  };
  return resolved?.object?.objectId;
}

async function inspectAriaNodeViaCdp(
  send: CdpSendFn,
  node: AriaSnapshotNode,
  tokens: string[],
  executionContextIds?: readonly number[],
): Promise<SecretFieldVerdict> {
  if (typeof node.backendDOMNodeId !== "number") {
    return { secret: null };
  }
  let objectId: string | undefined;
  try {
    objectId = await resolveNodeObjectId(send, node.backendDOMNodeId, executionContextIds);
    if (!objectId) {
      return { secret: null };
    }
    const called = (await send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: CALL_FUNCTION_DECLARATION,
      arguments: [
        {
          value: {
            tokens,
            ...(node.name ? { name: node.name } : {}),
            ...(node.description ? { description: node.description } : {}),
          },
        },
      ],
      returnByValue: true,
    })) as { result?: { value?: SecretFieldVerdict } };
    const verdict = called?.result?.value;
    if (!verdict || typeof verdict !== "object") {
      return { secret: null };
    }
    return {
      secret: typeof verdict.secret === "boolean" ? verdict.secret : null,
      ...(typeof verdict.maskName === "boolean" ? { maskName: verdict.maskName } : {}),
      ...(typeof verdict.maskDescription === "boolean" ? { maskDescription: verdict.maskDescription } : {}),
      ...(typeof verdict.maskPlaceholder === "boolean" ? { maskPlaceholder: verdict.maskPlaceholder } : {}),
    };
  } catch {
    return { secret: null };
  } finally {
    if (objectId) {
      await send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }
}

/**
 * Inspect value-role ARIA nodes through CDP by element kind (`type="password"`,
 * `autocomplete` secret tokens) and mask their `value`, shadow text descendants,
 * and any value-derived `name` or `description` before the raw ARIA snapshot
 * leaves the browser layer. Never returns or logs the DOM element's value.
 */
export async function maskAriaNodesViaCdp(
  send: CdpSendFn,
  nodes: AriaSnapshotNode[],
  opts?: MaskAriaNodesViaCdpOptions,
): Promise<AriaSnapshotNode[]> {
  const candidates = nodes
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => ARIA_VALUE_ROLES.has((node.role ?? "").toLowerCase()));
  if (candidates.length === 0) {
    return nodes;
  }
  const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
  const out = [...nodes];
  const asked = candidates.slice(0, SECRET_FIELDS_MAX_REFS);
  for (let from = 0; from < asked.length; from += CDP_PROBE_CONCURRENCY) {
    await Promise.all(
      asked.slice(from, from + CDP_PROBE_CONCURRENCY).map(async ({ node, index }) => {
        const verdict = await withTimeout(() => inspectAriaNodeViaCdp(send, node, tokens, opts?.executionContextIds), {
          timeoutMs: Math.max(1, opts?.timeoutMs ?? 500),
          label: "aria secret field probe",
        }).catch((): SecretFieldVerdict => ({ secret: null }));
        if (verdict.secret === false) {
          return;
        }
        const fallback = maskAriaNodeFallback(node);
        const rawVal = typeof node.value === "string" && node.value !== "" ? node.value : undefined;
        out[index] = {
          ...fallback,
          ...(verdict.maskName === true
            ? { name: MASKED_VALUE }
            : verdict.maskName === false && typeof node.name === "string"
              ? { name: node.name }
              : {}),
          ...(verdict.maskDescription === true ? { description: MASKED_VALUE } : {}),
          ...(rawVal !== undefined ? { value: MASKED_VALUE } : {}),
        };
        if ((maskSecretFieldDescendants(out, index) || rawVal !== undefined) && verdict.secret === null) {
          opts?.onUnchecked?.();
        }
      }),
    );
  }
  for (const { node, index } of candidates.slice(SECRET_FIELDS_MAX_REFS)) {
    out[index] = maskAriaNodeFallback(node);
    if (maskSecretFieldDescendants(out, index) || out[index] !== node) {
      opts?.onUnchecked?.();
    }
  }
  return out;
}
