import { WorkspaceReadFileInput } from "../../agents/tools/registry/tool-schemas.js";
import { declaredParameterNames, toolArgumentRefusalError } from "../../agents/tools/tool-arguments.js";

/**
 * The names an agent gives a line range when it reads part of a file. `workspace_read_file`
 * has no range: it returns the whole file, and a file past the inline limit comes back as a
 * reference with a preview. Agents sent `lines` twice in protocol test 5b, and the generic
 * refusal only listed the parameters the tool takes, which says nothing about where a range
 * can come from.
 */
const RANGE_PARAMETERS: readonly string[] = ["lines", "line_range", "range", "startLine", "endLine", "offset", "limit"];

/**
 * `workspace_read_file`'s own preparation: a call that names a line range is refused with
 * what the tool does instead, before the generic unknown-parameter check says less. Any
 * other call is returned as it came.
 */
export function refuseReadFileRange(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const sent = RANGE_PARAMETERS.filter((name) => Object.hasOwn(args, name));
  if (sent.length === 0) {
    return args;
  }
  const takes = declaredParameterNames(WorkspaceReadFileInput) ?? [];
  throw toolArgumentRefusalError(
    "workspace_read_file",
    [
      `${sent.map((name) => `\`${name}\``).join(", ")} ${sent.length === 1 ? "is" : "are"} not ${sent.length === 1 ? "a parameter" : "parameters"} of workspace_read_file: it has no line range and returns the whole file.`,
      `It takes: ${takes.join(", ")}.`,
      "To find a section of a large file, use workspace_search.",
      "The call did not run. Call it again with only the parameters it takes.",
    ].join("\n"),
  );
}
