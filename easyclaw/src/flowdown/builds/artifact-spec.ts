/**
 * How a compiled flow artifact is invoked: the command, its arguments, and the
 * integrity seal that makes a promoted snapshot tamper-evident.
 *
 * Split out of `runtime/artifact-runner.ts` because it is a PERSISTED SHAPE rather
 * than runner behaviour: it is what the `flow_builds.artifact` column holds, so
 * the build registry, the backup writer and the runner all describe the same
 * thing with it. The runner re-exports it, so nothing that named it there had
 * to change.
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
}
