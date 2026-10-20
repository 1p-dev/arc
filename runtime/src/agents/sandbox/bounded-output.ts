/**
 * A cap on what the gateway buffers from a command that runs inside a sandbox.
 *
 * Whatever runs as the sandbox's user can write to the session's stdout and
 * stderr directly (through `/proc/<pid>/fd`, a planted shell rc file or a
 * detached child), whatever the remote script meant to print. The gateway
 * collects that output in memory, so without a cap a single command can grow
 * the gateway until it is killed (public sandbox audit A5, review of
 * 2026-10-20). The runner kills the command and rejects as soon as a cap is
 * passed, before the excess is ever held.
 */

export const SANDBOX_OUTPUT_LIMIT_CODE = "SANDBOX_OUTPUT_LIMIT" as const;

/** What a sandbox command may print when its caller names no cap of its own. */
export const SANDBOX_DEFAULT_MAX_STDOUT_BYTES = 64 * 1024 * 1024;
export const SANDBOX_DEFAULT_MAX_STDERR_BYTES = 1024 * 1024;

export type SandboxOutputLimitError = Error & { code: typeof SANDBOX_OUTPUT_LIMIT_CODE; stream: "stdout" | "stderr" };

export function isSandboxOutputLimitError(error: unknown): error is SandboxOutputLimitError {
  return error instanceof Error && (error as { code?: unknown }).code === SANDBOX_OUTPUT_LIMIT_CODE;
}

/** Collects one stream up to `limit` bytes; `push` answers false once the stream has passed it. */
export class BoundedOutput {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;

  constructor(
    readonly stream: "stdout" | "stderr",
    readonly limit: number,
  ) {}

  push(chunk: Buffer | string): boolean {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.bytes += buffer.length;
    if (this.bytes > this.limit) {
      return false;
    }
    this.chunks.push(buffer);
    return true;
  }

  get exceeded(): boolean {
    return this.bytes > this.limit;
  }

  buffer(): Buffer {
    return Buffer.concat(this.chunks);
  }

  limitError(): SandboxOutputLimitError {
    return Object.assign(new Error(`sandbox command ${this.stream} passed ${this.limit} bytes`), {
      code: SANDBOX_OUTPUT_LIMIT_CODE,
      stream: this.stream,
    });
  }
}
