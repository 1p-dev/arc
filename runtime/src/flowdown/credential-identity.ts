/**
 * Validate the credential identities a build chat resolved for a compile.
 *
 * #604. A compiler worker cannot call `connections` -- that surface is
 * owner-facing-main-only by design, and widening it would move a policy
 * boundary into an unattended background process. So the identity has to reach
 * the worker some other way, and the sealed workflow is the only channel the
 * server verifies.
 *
 * Three live runs established the shape. Two cross-project compiles never
 * reached implementation; one same-project compile wrote the artifact, passed
 * every test, and was then refused at `flow_build` with:
 *
 *   Flowdown vault binding 'gmail_readonly' requires bindingId, consumer and purpose
 *
 * having declared `{name, capability, access}` -- a capability with no
 * identifier at all. The seal had confirmed authorisation without saying what
 * to bind to, so the worker had nothing to write.
 *
 * This validates only what it can prove: that an identity a caller supplies is
 * complete in one of the two accepted shapes. It does NOT decide whether a flow
 * needs a credential in the first place -- that requires reading intent out of
 * FLOW.md prose, and is deliberately left alone.
 */

import type { FlowdownCredentialIdentity } from "../orchestration/types.js";

/** Lowercase letters, digits, hyphens; the shape flow_build accepts for adapter and capability ids. */
export const FLOWDOWN_CONNECTION_ID_PATTERN = "^[a-z0-9][a-z0-9-]{0,63}$";
/** The access field: readonly/readwrite and adapter-specific variants; never a dotted capability. */
export const FLOWDOWN_ACCESS_PATTERN = "^[a-z0-9][a-z0-9_-]{0,63}$";

/**
 * JSON schema for one credential identity, shared by flowdown_check_capabilities
 * and job_create so the tool-argument validator refuses a mis-shaped one before
 * either tool runs. Explicit on purpose: `items: {type: "object"}` let
 * `capability: "gmail.readonly"` through to flow_build on 2026-08-23, where it
 * was refused after the artifact and its tests were done. A pattern here costs
 * the agent one retry in the chat instead.
 */
export const FlowdownCredentialIdentitySchema = {
  type: "object",
  required: ["name"],
  properties: {
    name: {
      type: "string",
      pattern: "^[a-z][a-z0-9_-]{0,63}$",
      description: "Binding name the artifact uses with rt.credentials.",
    },
    connectionRef: {
      type: "object",
      description: "Catalogue connection. The connection's vault item id is this id.",
      required: ["source", "provider", "adapter", "id"],
      properties: {
        source: { type: "string", enum: ["connection"] },
        provider: { type: "string", enum: ["player-one"] },
        adapter: {
          type: "string",
          pattern: FLOWDOWN_CONNECTION_ID_PATTERN,
          description: "Catalogue adapter id, e.g. google-workspace.",
        },
        id: { type: "string", minLength: 1, maxLength: 200 },
      },
    },
    capability: {
      type: "string",
      pattern: FLOWDOWN_CONNECTION_ID_PATTERN,
      description:
        "The adapter's published capability id: lowercase letters, digits, hyphens (gmail, calendar, drive, …). The access level is NOT part of it.",
    },
    access: {
      type: "string",
      pattern: FLOWDOWN_ACCESS_PATTERN,
      description: "readonly or readwrite (adapter-specific variants allowed).",
    },
    bindingId: {
      type: "string",
      minLength: 1,
      description: "Long-tail only: an opaque broker binding minted FOR the flow.",
    },
    consumer: { type: "string", minLength: 1 },
    purpose: { type: "string", minLength: 1 },
  },
} as const;

export type CredentialIdentityCheck =
  | { ok: true; credentials: FlowdownCredentialIdentity[] }
  | {
      ok: false;
      error:
        | "flowdown_credential_identity_incomplete"
        | "flowdown_credential_identity_unopenable"
        | "flowdown_credential_capability_unoffered";
      message: string;
    };

export type CredentialIdentityCheckOptions = {
  /**
   * Adapter ids the connections catalogue publishes. A credential whose
   * `consumer` names one of these is catalogue-backed and must be sealed as a
   * `connectionRef`: a `bindingId` is minted for an agent and a flow run can
   * never open it (#606, #607). Empty means the catalogue could not be read,
   * and the check fails open rather than refusing every build.
   */
  catalogueAdapters?: readonly string[];
  /**
   * Adapter id → the capability ids it publishes. A `connectionRef` whose
   * `capability` is not in its adapter's list is refused here, in the chat,
   * naming the offered ids -- `gmail.readonly` is a plausible guess for a
   * Gmail connection and is not an id; the id is `gmail` and readonly is the
   * `access` field. Without this the guess is caught by `flow_build`'s
   * pattern check after the artifact and its tests are done. An adapter
   * absent from the map, or an empty map, means "cannot tell": fail open.
   */
  catalogueCapabilities?: Readonly<Record<string, readonly string[]>>;
};

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Which required fields are absent, for the shape the entry is closest to. */
function missingFields(entry: Record<string, unknown>): string[] {
  const connection = entry.connectionRef;
  // An entry that names either identifier is judged against that shape only;
  // reporting both shapes' fields would bury the one the caller actually meant.
  if (connection !== undefined) {
    const ref = (connection ?? {}) as Record<string, unknown>;
    return [
      ...(ref.source === "connection" ? [] : ["connectionRef.source"]),
      ...(isNonEmpty(ref.provider) ? [] : ["connectionRef.provider"]),
      ...(isNonEmpty(ref.adapter) ? [] : ["connectionRef.adapter"]),
      ...(isNonEmpty(ref.id) ? [] : ["connectionRef.id"]),
      ...(isNonEmpty(entry.capability) ? [] : ["capability"]),
    ];
  }
  if (entry.bindingId !== undefined) {
    return [
      ...(isNonEmpty(entry.bindingId) ? [] : ["bindingId"]),
      ...(isNonEmpty(entry.consumer) ? [] : ["consumer"]),
      ...(isNonEmpty(entry.purpose) ? [] : ["purpose"]),
    ];
  }
  // Neither identifier chosen. Name connectionRef first: a connections-backed
  // credential's vault item id IS its connectionRef id, so that is the shape
  // most callers here actually need, and the opaque one they can mint from a
  // chat cannot be opened by a flow run at all.
  return ["connectionRef (catalogue connection) or bindingId (long-tail service)"];
}

/**
 * Check every supplied identity. Returns the list unchanged when all are
 * complete, so a caller can seal exactly what it validated.
 */
export function checkFlowdownCredentialIdentities(
  value: unknown,
  options: CredentialIdentityCheckOptions = {},
): CredentialIdentityCheck {
  if (value === undefined) {
    return { ok: true, credentials: [] };
  }
  if (!Array.isArray(value)) {
    return {
      ok: false,
      error: "flowdown_credential_identity_incomplete",
      message: "credentials must be an array of resolved credential identities.",
    };
  }

  // Structurally complete is not the same as openable. Two builds today sealed
  // {bindingId, consumer: "google-workspace", purpose} -- a complete triple --
  // passed this check, passed acceptance, and were denied at the first real
  // run with binding_mismatch: the binding belonged to agent:main and the
  // caller was the flow. A catalogue adapter named as the consumer is the
  // tell, and it is definite: for a catalogue connection the vault item id IS
  // the connectionRef id, so connectionRef is always the shape that opens.
  const catalogue = new Set((options.catalogueAdapters ?? []).map((id) => id.trim().toLowerCase()));
  const unopenable: string[] = [];
  const unoffered: string[] = [];

  const faults: string[] = [];
  const shapesSeen: Array<"connection" | "binding" | "neither"> = [];
  for (const [index, raw] of value.entries()) {
    const entry = (raw ?? {}) as Record<string, unknown>;
    shapesSeen.push(
      entry.connectionRef !== undefined ? "connection" : entry.bindingId !== undefined ? "binding" : "neither",
    );
    if (
      entry.bindingId !== undefined &&
      isNonEmpty(entry.consumer) &&
      catalogue.has(entry.consumer.trim().toLowerCase())
    ) {
      const label = isNonEmpty(entry.name) ? `'${entry.name}'` : `credentials[${index}]`;
      unopenable.push(`${label} (consumer '${entry.consumer.trim()}')`);
    }
    const ref = entry.connectionRef as Record<string, unknown> | undefined;
    if (ref && isNonEmpty(ref.adapter) && isNonEmpty(entry.capability)) {
      const adapter = ref.adapter.trim().toLowerCase();
      const offered = options.catalogueCapabilities?.[adapter];
      const capability = entry.capability.trim().toLowerCase();
      if (offered && offered.length > 0 && !offered.includes(capability)) {
        const label = isNonEmpty(entry.name) ? `'${entry.name}'` : `credentials[${index}]`;
        // A dotted suffix is the common guess: the caller folded the access
        // level into the id. Say so by name, because "not offered" alone sends
        // them hunting for a synonym rather than splitting the field.
        const folded = capability.includes(".")
          ? ` -- '${capability}' looks like a capability with the access level folded in; the id is the part before the dot and the level belongs in 'access'`
          : "";
        unoffered.push(
          `${label}: '${adapter}' does not offer capability '${entry.capability.trim()}'; it offers ${offered.map((id) => `'${id}'`).join(", ")}${folded}`,
        );
      }
    }
    const label = isNonEmpty(entry.name) ? `'${entry.name}'` : `credentials[${index}]`;
    if (!isNonEmpty(entry.name)) {
      faults.push(`${label} is missing name`);
    }
    const missing = missingFields(entry);
    if (missing.length > 0) {
      faults.push(`${label} is missing ${missing.join(", ")}`);
    }
  }
  if (unoffered.length > 0) {
    return {
      ok: false,
      error: "flowdown_credential_capability_unoffered",
      message:
        `Resolve the capability in this chat before sealing: ${unoffered.join("; ")}. ` +
        "flow_build validates the capability id against the same list and refuses after the artifact " +
        "and its tests are written; fixing it here costs nothing.",
    };
  }
  if (unopenable.length > 0) {
    return {
      ok: false,
      error: "flowdown_credential_identity_unopenable",
      message:
        `A catalogue-backed credential must be sealed as a connectionRef: ${unopenable.join("; ")}. ` +
        "A bindingId is minted for an agent and a flow run can never open it -- the build would be " +
        "accepted and then denied with binding_mismatch on its first real run. Seal " +
        '{name, connectionRef: {source: "connection", provider, adapter, id}, capability} instead; ' +
        "the connection's vault item id is that connectionRef id.",
    };
  }
  if (faults.length > 0) {
    // Explain only the shape the caller reached for. Listing both puts the
    // fields of the one they did not choose in front of them, which is how a
    // caller ends up supplying a bindingId for a catalogue connection.
    const shapes = new Set(shapesSeen);
    const hint =
      shapes.size === 1 && shapes.has("connection")
        ? "A catalogue connection needs connectionRef (source, provider, adapter, id) and capability. "
        : shapes.size === 1 && shapes.has("binding")
          ? "A vault binding needs bindingId, consumer and purpose. "
          : "A catalogue connection needs connectionRef (source, provider, adapter, id) and capability; " +
            "a vault binding needs bindingId, consumer and purpose. ";
    return {
      ok: false,
      error: "flowdown_credential_identity_incomplete",
      message:
        `Resolve the credential identity in this chat before sealing: ${faults.join("; ")}. ` +
        hint +
        "The compiler cannot look these up: it has no access to the connections catalogue, " +
        "so an identity missing here becomes a build refused after the artifact is written.",
    };
  }
  return { ok: true, credentials: value as FlowdownCredentialIdentity[] };
}
