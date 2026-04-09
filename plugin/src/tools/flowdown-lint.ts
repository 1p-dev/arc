import nodePath from "node:path";
import nodeFs from "node:fs";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { runPass1 } from "../../../flowdown/lib/pass1.js";
import type { ParsedFlow, LintResult } from "../../../flowdown/lib/types.js";
import { formatJSON } from "../../../flowdown/lib/format.js";

export const FlowdownLintInput = {
  type: "object",
  required: ["path"],
  properties: {
    path: {
      type: "string",
      description:
        "Path to a .flow.md file or a directory containing them. Relative to the workspace root.",
    },
    structuralOnly: {
      type: "boolean",
      description:
        "Skip the LLM semantic pass (Pass 2). Defaults to true for tool use.",
    },
    flowsDir: {
      type: "string",
      description:
        "Directory to resolve RUN FLOW references against. Defaults to the directory containing the input file.",
    },
  },
};

function findFlowFiles(target: string): string[] {
  try {
    const stat = nodeFs.statSync(target, { throwIfNoEntry: false });
    if (!stat) return [];
    if (stat.isFile()) return target.endsWith(".flow.md") ? [target] : [];
    if (stat.isDirectory()) {
      const entries = nodeFs.readdirSync(target, { recursive: true }) as string[];
      return entries.filter((e) => e.endsWith(".flow.md")).map((e) => nodePath.join(target, e));
    }
  } catch { /* ignore */ }
  return [];
}

function lintFile(
  filePath: string,
  flowsDir: string,
  allFlows: ParsedFlow[] | null,
): { filename: string; flow: ParsedFlow; pass1Results: LintResult[]; errors: number; warnings: number } {
  const content = nodeFs.readFileSync(filePath, "utf-8");
  const filename = nodePath.basename(filePath);
  const flow = parseFlow(content, filename);
  const pass1Results = runPass1(flow, { flowsDir, allFlows: allFlows ?? undefined });
  const all = pass1Results;
  return {
    filename,
    flow,
    pass1Results,
    errors: all.filter((r) => r.status === "error").length,
    warnings: all.filter((r) => r.status === "warning").length,
  };
}

export function createFlowdownLintTool(workspaceDir: string) {
  return {
    name: "flowdown_lint",
    label: "Flowdown Lint",
    description:
      "Validate a Flowdown (.flow.md) file against the Flowdown spec. " +
      "Returns structural lint results: missing sections, bad GOTOs, unreachable steps, " +
      "error coverage gaps, circular references, and style issues.",
    parameters: FlowdownLintInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const rawPath = params.path as string;
      if (!rawPath) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "missing_path", message: "path parameter is required" }) }] };
      }

      const resolved = nodePath.isAbsolute(rawPath) ? rawPath : nodePath.join(workspaceDir, rawPath);
      const flowsDir = params.flowsDir
        ? nodePath.isAbsolute(params.flowsDir as string)
          ? (params.flowsDir as string)
          : nodePath.join(workspaceDir, params.flowsDir as string)
        : undefined;

      const files = findFlowFiles(resolved);
      if (files.length === 0) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `No .flow.md files found at "${rawPath}"` }) }] };
      }

      let allFlows: ParsedFlow[] | null = null;
      if (files.length > 1) {
        allFlows = files.map((f) => parseFlow(nodeFs.readFileSync(f, "utf-8"), nodePath.basename(f)));
      }

      const results = files.map((f) =>
        lintFile(f, flowsDir || nodePath.dirname(f), allFlows),
      );

      const output = results.length === 1
        ? formatJSON(results[0].filename, results[0].flow, results[0].pass1Results, null)
        : results.map((r) => formatJSON(r.filename, r.flow, r.pass1Results, null));

      return { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] };
    },
  };
}

/**
 * Gateway method handler for flowdown.lint -- called by the UI.
 * Expects absolute paths (the UI knows its workspace root).
 */
export async function handleFlowdownLint({ params, respond }: any) {
  const rawPath = params?.path as string | undefined;
  if (!rawPath) return respond(false, { error: "missing_path" });

  const resolved = rawPath;
  const flowsDir = (params.flowsDir as string | undefined) || undefined;

  const files = findFlowFiles(resolved);
  if (files.length === 0) return respond(false, { error: "not_found", message: `No .flow.md files at "${rawPath}"` });

  let allFlows: ParsedFlow[] | null = null;
  if (files.length > 1) {
    allFlows = files.map((f) => parseFlow(nodeFs.readFileSync(f, "utf-8"), nodePath.basename(f)));
  }

  const results = files.map((f) =>
    lintFile(f, flowsDir || nodePath.dirname(f), allFlows),
  );

  const output = results.length === 1
    ? formatJSON(results[0].filename, results[0].flow, results[0].pass1Results, null)
    : results.map((r) => formatJSON(r.filename, r.flow, r.pass1Results, null));

  respond(true, output);
}
