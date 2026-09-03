/**
 * flow_compilation_notes -- structured writer for `compilation-notes.md` (and
 * `provider-notes.md`).
 *
 * Why this exists: the compiler skill is explicit about what
 * compilation-notes.md must contain (source hash, npm packages + why,
 * stable connection or credential-binding names, sample event paths, reusable decisions,
 * pitfalls). Raw `write` lets the LLM put any prose in there -- we've
 * seen freeform paraphrases of the operator's request show up where
 * the structured compile-decisions should be, and invented integrations
 * like "Frank's Gmail CLI access" slip in unchecked.
 *
 * Same shape as save_memory: structured input, the tool writes the file
 * in the canonical form, the agent doesn't get to free-prose its way
 * around the contract.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { requireWorkspaceAccess, type WorkspaceCallerContext } from "../../../workspaces/access.js";
import { workspaceGet } from "../../../workspaces/manager.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

type PackageEntry = { name: string; why?: string };
type CredentialEntry = { name: string; why?: string };
type PitfallEntry = { kind: "safe_to_heal" | "warn_operator"; description: string };

type NotesInput = {
  flowName?: string;
  providerName?: string;
  kind?: "flow" | "provider";
  workspaceId?: string;
  sourceHash: string;
  packages?: PackageEntry[];
  credentials?: CredentialEntry[];
  samples?: string[];
  decisions?: string[];
  pitfalls?: PitfallEntry[];
  notes?: string;
};

function bulletList(items: string[] | undefined, fallback: string): string {
  if (!items || items.length === 0) {
    return `_${fallback}_`;
  }
  return items.map((line) => `- ${line.trim()}`).join("\n");
}

function packageList(items: PackageEntry[] | undefined): string {
  if (!items || items.length === 0) {
    return "_No external npm packages besides Flowdown CLI._";
  }
  return items
    .map((p) => {
      const why = p.why ? ` — ${p.why.trim()}` : "";
      return `- \`${p.name}\`${why}`;
    })
    .join("\n");
}

function credentialList(items: CredentialEntry[] | undefined): string {
  if (!items || items.length === 0) {
    return "_None._";
  }
  return items
    .map((c) => {
      const why = c.why ? ` — ${c.why.trim()}` : "";
      return `- \`${c.name}\`${why}`;
    })
    .join("\n");
}

function pitfallBlock(items: PitfallEntry[] | undefined): string {
  if (!items || items.length === 0) {
    return "_None._";
  }
  const safe = items.filter((p) => p.kind === "safe_to_heal");
  const warn = items.filter((p) => p.kind === "warn_operator");
  const parts: string[] = [];
  if (safe.length > 0) {
    parts.push(
      "### Safe to fix (runtime healing may auto-correct)",
      safe.map((p) => `- ${p.description.trim()}`).join("\n"),
    );
  }
  if (warn.length > 0) {
    parts.push("### Warn the operator (do not auto-heal)", warn.map((p) => `- ${p.description.trim()}`).join("\n"));
  }
  return parts.join("\n\n");
}

function renderNotes(input: NotesInput, name: string, isProvider: boolean): string {
  const heading = isProvider ? `# Provider Notes: ${name}` : `# Compilation Notes: ${name}`;
  const now = new Date().toISOString();

  return [
    heading,
    "",
    `_Updated ${now}. Source hash:_ \`${input.sourceHash}\``,
    "",
    "## npm packages",
    "",
    packageList(input.packages),
    "",
    "## Connections and credential bindings",
    "",
    "Stable connection or binding names only — never secret values, descriptors, files or raw environment keys.",
    "",
    credentialList(input.credentials),
    "",
    "## Sample events relied on",
    "",
    bulletList(input.samples, "No sample event paths recorded."),
    "",
    "## Reusable decisions",
    "",
    bulletList(input.decisions, "No reusable decisions recorded."),
    "",
    "## Pitfalls",
    "",
    pitfallBlock(input.pitfalls),
    ...(input.notes && input.notes.trim() ? ["", "## Notes", "", input.notes.trim()] : []),
    "",
  ].join("\n");
}

export function createFlowCompilationNotesTool(workspaceDir?: string, callerContext: WorkspaceCallerContext = {}) {
  return {
    name: "flow_compilation_notes",
    label: "Save Compilation Notes",
    description:
      "Write or update a flow's `compilation-notes.md` (or a provider's `provider-notes.md`) in the canonical structured shape: source hash, npm packages, stable connection or credential-binding names, sample paths, reusable decisions and pitfalls. Use this instead of a raw write. Pass `flowName` for flows or `providerName` for providers. Required: `sourceHash`.",
    parameters: {
      type: "object",
      required: ["sourceHash"],
      properties: {
        flowName: {
          type: "string",
          description: "Flow name (the directory under flows/). Required when writing compilation-notes.md.",
        },
        providerName: {
          type: "string",
          description:
            'Provider name (the directory under trigger-providers/). Required when writing provider-notes.md. Set `kind: "provider"` too.',
        },
        kind: {
          type: "string",
          enum: ["flow", "provider"],
          description:
            'Whether this is a flow or a provider. Defaults to "flow" if flowName is set, "provider" if providerName is set.',
        },
        workspaceId: {
          type: "string",
          description:
            "Workspace id, used to resolve the on-disk path. If omitted, the tool falls back to the workspace the agent is in.",
        },
        sourceHash: {
          type: "string",
          description:
            "Hash of the source file (FLOW.md or PROVIDER.md) this compile was made against. Lets future compiles see whether notes are still aligned with current source.",
        },
        packages: {
          type: "array",
          description:
            'npm packages the artifact uses, with a short reason for each. e.g. `[{ name: "imapflow", why: "IMAP APPEND-to-Drafts" }, { name: "nodemailer", why: "compose RFC 5322" }]`.',
          items: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", description: "Package name as imported." },
              why: { type: "string", description: "One short reason this package is used here." },
            },
          },
        },
        credentials: {
          type: "array",
          description:
            "Stable catalogue connection references or direct broker-binding names used by the artifact. Never include secret values, descriptors, credential files or raw environment keys.",
          items: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", description: "Stable connection reference or binding name." },
              why: { type: "string", description: "One short reason." },
            },
          },
        },
        samples: {
          type: "array",
          description:
            'Paths to sample events the artifact relies on, relative to the flow / provider directory. e.g. `["sample-events/channel.message.json"]`.',
          items: { type: "string" },
        },
        decisions: {
          type: "array",
          description:
            "Reusable decisions for future compiles: send route, polling interval, retry policy, operator-specific quirks. One per item, short sentences.",
          items: { type: "string" },
        },
        pitfalls: {
          type: "array",
          description:
            "Failure modes and how to handle them. `safe_to_heal` means runtime healing may auto-correct; `warn_operator` means stop and ask.",
          items: {
            type: "object",
            required: ["kind", "description"],
            properties: {
              kind: { type: "string", enum: ["safe_to_heal", "warn_operator"] },
              description: { type: "string" },
            },
          },
        },
        notes: {
          type: "string",
          description:
            "Optional freeform appendix for anything else that doesn't fit the structured fields. Keep it short.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const input = params as unknown as NotesInput;
        if (typeof input.sourceHash !== "string" || !input.sourceHash.trim()) {
          return err("invalid_input", "sourceHash is required");
        }

        const flowName = typeof input.flowName === "string" ? input.flowName.trim() : "";
        const providerName = typeof input.providerName === "string" ? input.providerName.trim() : "";
        if (!flowName && !providerName) {
          return err("invalid_input", "either flowName or providerName must be set");
        }
        if (flowName && providerName) {
          return err("invalid_input", "set flowName OR providerName, not both");
        }

        const kind: "flow" | "provider" =
          input.kind === "provider" || (!flowName && providerName) ? "provider" : "flow";
        const name = kind === "provider" ? providerName : flowName;
        // oxlint-disable-next-line no-control-regex -- a NUL or separator in a file name is what this rejects.
        if (name === "." || name === ".." || /[\\/\0]/.test(name)) {
          return err("invalid_input", `${kind} name must be a single directory name`);
        }
        const subdir = kind === "provider" ? "trigger-providers" : "flows";
        const filename = kind === "provider" ? "provider-notes.md" : "compilation-notes.md";

        // Resolve the workspace path. Prefer workspaceId; fall back to the
        // workspaceDir the agent's running in.
        let workspaceRoot: string | null = null;
        if (typeof input.workspaceId === "string" && input.workspaceId.trim()) {
          const ws = await workspaceGet(input.workspaceId.trim());
          if (!ws?.localPath) {
            return err("workspace_not_found", "workspace_not_found_or_inaccessible");
          }
          try {
            workspaceRoot = (await requireWorkspaceAccess(ws.id, callerContext, "manage")).workspace.localPath;
          } catch (error) {
            return err("workspace_access_denied", (error as Error).message);
          }
        }
        if (!workspaceRoot) {
          workspaceRoot = workspaceDir ?? null;
        }
        if (!workspaceRoot) {
          return err("no_workspace", "could not resolve workspace path; pass workspaceId or run inside a workspace");
        }

        const dir = path.join(workspaceRoot, subdir, name);
        const filePath = path.join(dir, filename);

        await fs.mkdir(dir, { recursive: true });
        const body = renderNotes(input, name, kind === "provider");
        await fs.writeFile(filePath, body, "utf-8");

        return ok({
          saved: true,
          kind,
          name,
          path: filePath,
          sourceHash: input.sourceHash,
          message: `Saved ${filename} for ${kind} '${name}'.`,
        });
      } catch (error) {
        return err("save_failed", (error as Error).message);
      }
    },
  };
}
