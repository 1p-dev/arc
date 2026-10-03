/**
 * How a compiled flow artifact is invoked: the command, its arguments, and the
 * integrity seal that makes a promoted snapshot tamper-evident.
 *
 * Split out of `runtime/artifact-runner.ts` because it is a PERSISTED SHAPE rather
 * than runner behaviour: it is what the `flow_builds.artifact` column holds, so
 * the build registry, the backup writer and the runner all describe the same
 * thing with it. The runner re-exports it, so nothing that named it there had
 * to change. The one validator beside it is shared by the registry and the
 * runner, so the two cannot disagree about what a stored spec may carry.
 */

export interface FlowArtifactSpec {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Server-computed content seal for promoted accepted snapshots. */
  integrityHash?: string;
  /** Version 2 seals executable intent independently of host filesystem modes. */
  integrityVersion?: 2;
  /** Canonical POSIX paths, relative to cwd, that must remain executable. */
  executableFiles?: string[];
  /**
   * Internal-only config staged for an acceptance run. It is deliberately not
   * part of the flow_build tool schema and is honoured only in smoke mode.
   */
  acceptanceConfigPath?: string;
  /**
   * The named agents this build may call besides the run's own agent and
   * passthrough: every `agent:<id>` the sealed FLOW.md declares under
   * `## Requires` (#919). Written by the build from the sealed source, never
   * taken from the compiler, and added to the runtime grant of every run of
   * the build. Absent on builds accepted before it existed, whose grant is
   * unchanged until they are rebuilt.
   */
  runtimeAgents?: string[];
}

/**
 * Validate a stored or supplied `runtimeAgents` list: an array of agent ids,
 * trimmed and de-duplicated. Absent stays absent, so a legacy spec serialises
 * exactly as it did.
 */
export function normaliseRuntimeAgents(value: unknown): string[] | undefined {
  if (value == null) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error("artifact.runtimeAgents must be an array of agent ids");
  }
  return [...new Set(value.map((entry: string) => entry.trim()))];
}
