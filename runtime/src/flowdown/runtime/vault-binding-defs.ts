import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { normalizeLegacyRefsDeep } from "../../canon/legacy-names.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { FlowArtifactSpec } from "../builds/artifact-spec.js";

export const FLOWDOWN_VAULT_BINDINGS_ENV = "FLOWDOWN_VAULT_BINDINGS_JSON";

export interface FlowVaultBindingDefinition {
  name: string;
  bindingId?: string;
  consumer?: string;
  purpose?: string;
  connectionRef?: {
    source: "connection";
    provider: "player-one";
    adapter: string;
    id: string;
  };
  capability?: string;
  access?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseFlowVaultBindingDefinitions(input: unknown): FlowVaultBindingDefinition[] {
  const value = normalizeLegacyRefsDeep(input);
  const credentials =
    isPlainObject(value) && Array.isArray(value.credentials) ? value.credentials : Array.isArray(value) ? value : [];
  if (credentials.length > 32) {
    throw new Error("Flowdown vault bindings exceed the per-artifact limit of 32");
  }

  const definitions: FlowVaultBindingDefinition[] = [];
  const names = new Set<string>();
  for (const entry of credentials) {
    const legacy =
      typeof entry === "string" ||
      (isPlainObject(entry) &&
        (typeof entry.envVar === "string" ||
          typeof entry.path === "string" ||
          typeof entry.file === "string" ||
          typeof entry.credentialsPath === "string" ||
          (typeof entry.name === "string" && /\.json$/iu.test(entry.name))));
    if (legacy) {
      throw new Error(
        "Flowdown credential files and *_CREDENTIALS_PATH bindings are retired. " +
          "Use heal-vault-migration, approve an exact broker binding, then recompile with " +
          "{name, bindingId, consumer, purpose}. Plaintext fallback is disabled.",
      );
    }
    if (!isPlainObject(entry)) {
      throw new Error("Flowdown vault binding must be an object");
    }
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const connection = isPlainObject(entry.connectionRef) ? entry.connectionRef : undefined;
    const connectionId = typeof connection?.id === "string" ? connection.id.trim() : "";
    const connectionAdapter = typeof connection?.adapter === "string" ? connection.adapter.trim().toLowerCase() : "";
    const capability = typeof entry.capability === "string" ? entry.capability.trim().toLowerCase() : "";
    const access = typeof entry.access === "string" ? entry.access.trim().toLowerCase() : entry.access;
    const bindingId = typeof entry.bindingId === "string" ? entry.bindingId.trim() : "";
    const consumer = typeof entry.consumer === "string" ? entry.consumer.trim() : "";
    const purpose = typeof entry.purpose === "string" ? entry.purpose.trim() : "";
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(name)) {
      throw new Error("Flowdown vault binding name must use 1-64 lowercase letters, numbers, '_' or '-'");
    }
    if (connection) {
      const faults: string[] = [];
      if (connection.source !== "connection") {
        faults.push(`connectionRef.source must be "connection"`);
      }
      if (connection.provider !== "player-one") {
        faults.push(`connectionRef.provider must be "player-one"`);
      }
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(connectionAdapter)) {
        faults.push(
          `connectionRef.adapter must be a catalogue adapter id (lowercase letters, digits, hyphens), got '${connectionAdapter}'`,
        );
      }
      if (!connectionId) {
        faults.push("connectionRef.id is required");
      } else if (connectionId.length > 200) {
        faults.push("connectionRef.id is too long");
      }
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(capability)) {
        faults.push(
          `capability must be the adapter's published capability id -- lowercase letters, digits and hyphens, e.g. 'gmail', 'calendar', 'drive' -- got '${capability}'` +
            (capability.includes(".")
              ? `; '${capability}' folds the access level into the id: use '${capability.split(".")[0]}' and put the level in access`
              : ""),
        );
      }
      if (access !== undefined && (typeof access !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(access))) {
        faults.push(`access must be readonly or readwrite, got '${textFromUnknown(access)}'`);
      }
      for (const [field, fieldValue] of [
        ["bindingId", bindingId],
        ["consumer", consumer],
        ["purpose", purpose],
      ] as const) {
        if (fieldValue) {
          faults.push(`${field} belongs to an opaque vault binding and cannot be combined with connectionRef`);
        }
      }
      if (faults.length > 0) {
        throw new Error(
          `Flowdown connection binding '${name || "unnamed"}' is not valid: ${faults.join("; ")}. ` +
            "A catalogue connection declares {name, connectionRef: {source, provider, adapter, id}, capability} and optionally access.",
        );
      }
      if (names.has(name)) {
        throw new Error(`Flowdown vault binding name is duplicated: ${name}`);
      }
      names.add(name);
      const accessValue = typeof access === "string" ? access : undefined;
      definitions.push({
        name,
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: connectionAdapter,
          id: connectionId,
        },
        capability,
        ...(accessValue ? { access: accessValue } : {}),
      });
      continue;
    }
    if (!bindingId || !consumer || !purpose) {
      const shapeless = !bindingId && !consumer && !purpose;
      throw new Error(
        shapeless
          ? `Flowdown credential '${name || "unnamed"}' declares no binding identity. ` +
              "A catalogue connection (google-workspace and other adapters) declares " +
              "connectionRef {source, provider, adapter, id} plus capability; the " +
              "connection's vault item id is that connectionRef id. A long-tail service " +
              "with no adapter declares bindingId, consumer and purpose. The build chat " +
              "resolves whichever applies and seals it."
          : `Flowdown vault binding '${name || "unnamed"}' requires bindingId, consumer and purpose`,
      );
    }
    if (names.has(name)) {
      throw new Error(`Flowdown vault binding name is duplicated: ${name}`);
    }
    names.add(name);
    definitions.push({ name, bindingId, consumer, purpose });
  }
  return definitions;
}

export function readFlowBuildVaultBindings(artifact: FlowArtifactSpec): FlowVaultBindingDefinition[] {
  const encoded = artifact.env?.[FLOWDOWN_VAULT_BINDINGS_ENV];
  if (encoded) {
    try {
      return parseFlowVaultBindingDefinitions(JSON.parse(encoded));
    } catch (cause) {
      if (cause instanceof Error && cause.message.startsWith("Flowdown")) {
        throw cause;
      }
      throw new Error("Flowdown vault binding metadata is invalid; recompile via heal-vault-migration", {
        cause,
      });
    }
  }
  if (!artifact.cwd) {
    return [];
  }
  const manifestPath = nodePath.join(artifact.cwd, "manifest.json");
  if (!nodeFs.existsSync(manifestPath)) {
    return [];
  }
  try {
    const manifest = JSON.parse(nodeFs.readFileSync(manifestPath, "utf8")) as unknown;
    const bindings = isPlainObject(manifest) && isPlainObject(manifest.bindings) ? manifest.bindings : undefined;
    return parseFlowVaultBindingDefinitions(bindings);
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("Flowdown")) {
      throw cause;
    }
    throw new Error("Flowdown manifest vault bindings are invalid; recompile via heal-vault-migration", {
      cause,
    });
  }
}
