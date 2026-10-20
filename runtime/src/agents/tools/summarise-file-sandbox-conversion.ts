/**
 * summarise_file's document conversion for a sandboxed (jailed) agent: run
 * inside the agent's own sandbox, never on the host.
 *
 * A public sandboxed agent's documents come from strangers, and MarkItDown and
 * pdftotext parse them. Run on the host they run as the gateway user, so a
 * converter bug reached through a crafted file is an escape out of the jail
 * (public sandbox audit 2026-10-19, item A5). Here the converter runs over the
 * sandbox's own command channel (the jail's loopback SSH), as the jail's Linux
 * user, on the file where it already lies in the jail, under rlimits on CPU
 * time, address space, output size and process count, a wall-clock timeout and
 * a lowered priority. What comes back is the Markdown on stdout. The script
 * prints at most `outputBytes` of it, but a converter that has been subverted
 * runs as the same user and can write to the session's stdout itself, so the
 * cap that holds is the gateway's: the channel is killed once its stdout
 * passes `outputBytes` (`maxStdoutBytes`, `agents/sandbox/bounded-output.ts`).
 *
 * The tools it needs are coreutils and util-linux (`timeout`, `nice`,
 * `mktemp`, `prlimit`), which the tenant image and a bare-metal host both carry.
 * When one is missing the script refuses rather than converting without limits.
 *
 * What it does not do: cut the network (the converter has the jail's network,
 * no more) or bound the jail user's memory and CPU in total (those rlimits are
 * per process; that needs a cgroup per jail).
 */

import type { SandboxBackendCommandParams, SandboxBackendCommandResult } from "../sandbox/backend.js";
import { isSandboxOutputLimitError } from "../sandbox/bounded-output.js";

export type SandboxCommandRunner = (params: SandboxBackendCommandParams) => Promise<SandboxBackendCommandResult>;

export type SandboxConversionLimits = {
  /** CPU seconds before SIGXCPU; the hard limit, SIGKILL, is five seconds later. */
  cpuSeconds: number;
  /** Wall-clock seconds before the converter is stopped. */
  wallSeconds: number;
  /** Address space per process. MarkItDown needs about 400 MiB with one BLAS thread. */
  addressSpaceBytes: number;
  /** Largest file the converter may write, and so the most Markdown that comes back. */
  outputBytes: number;
  /**
   * RLIMIT_NPROC, counted over every process and thread of the jail's user, so
   * it is shared by that agent's concurrent conversions. MarkItDown's
   * onnxruntime starts a thread per core. Lowered to the jail's own hard limit
   * when that is smaller, since an unprivileged process cannot raise it.
   */
  processes: number;
};

export const SANDBOX_CONVERSION_LIMITS: SandboxConversionLimits = {
  cpuSeconds: 120,
  wallSeconds: 300,
  addressSpaceBytes: 1024 * 1024 * 1024,
  outputBytes: 8 * 1024 * 1024,
  processes: 512,
};

/** How long the gateway waits beyond the sandbox's own wall clock before it gives up on the channel. */
const CHANNEL_GRACE_MS = 30_000;
const STDERR_TAIL_BYTES = 4_000;
/** The script's own stderr is a tail of at most `STDERR_TAIL_BYTES`; anything past this is not the script's. */
const MAX_CHANNEL_STDERR_BYTES = 64 * 1024;

const EXIT = {
  sourceRefused: 80,
  confinementUnavailable: 81,
  markitdownUnavailable: 82,
  extractorsUnavailable: 83,
  timedOut: 84,
  cpuLimit: 85,
  outputTooLarge: 86,
  failed: 87,
  temporaryDirectoryFailed: 88,
  killed: 89,
  outputNotRegular: 90,
} as const;

/**
 * Runs as `/bin/sh -c` in the sandbox, as the jail's user. Positional
 * arguments: source path, workspace root (both as the sandbox sees them), the
 * extension without its dot, then the limits. Exit codes are `EXIT` above; on
 * success stdout is the Markdown and nothing else.
 *
 * The source is canonicalised and must still be a regular, singly linked file
 * under the canonical workspace root, reached by the very path the bridge
 * resolved and checked: no symlink below the root, so the converter never
 * opens a file the bridge hides (another chat's upload folder, a write-only
 * file) through a link. That also closes the gap between the bridge's check
 * and the converter opening the file.
 * MarkItDown first, pdftotext for a PDF when MarkItDown is absent, as on the
 * host. Python ignores SIGXFSZ and fails with EFBIG instead, so an output file
 * that reached the size limit is read as "too large" whatever the exit status.
 * `timeout` answers 124 when the clock ran out and otherwise dies of the
 * converter's own signal: 152 is SIGXCPU (the CPU soft limit), 153 SIGXFSZ, 137
 * SIGKILL (the CPU hard limit, the kernel out of memory, or `-k` after a
 * converter ignored SIGTERM, which the elapsed time tells apart). No core
 * files, for `timeout` itself either when it re-raises one of those.
 */
export const SANDBOX_CONVERSION_SCRIPT = [
  "set -u",
  "ulimit -c 0",
  "src=$1; root=$2; kind=$3; cpu=$4; wall=$5; memory=$6; output=$7; processes=$8",
  `source_path=$(readlink -f -- "$src") || exit ${EXIT.sourceRefused}`,
  `root_path=$(readlink -f -- "$root") || exit ${EXIT.sourceRefused}`,
  "case $source_path in",
  '  "$root_path"/*) ;;',
  `  *) exit ${EXIT.sourceRefused} ;;`,
  "esac",
  `[ "\${source_path#"$root_path"/}" = "\${src#"$root"/}" ] || exit ${EXIT.sourceRefused}`,
  `[ -f "$source_path" ] || exit ${EXIT.sourceRefused}`,
  `[ "$(stat -c %h -- "$source_path")" = 1 ] || exit ${EXIT.sourceRefused}`,
  "for tool in prlimit timeout nice mktemp; do",
  `  command -v "$tool" >/dev/null 2>&1 || exit ${EXIT.confinementUnavailable}`,
  "done",
  'processes_hard=$(prlimit --pid $$ --nproc --output HARD --noheadings 2>/dev/null | tr -d " ")',
  "case $processes_hard in",
  "  ''|unlimited) ;;",
  '  *) if [ "$processes_hard" -lt "$processes" ]; then processes=$processes_hard; fi ;;',
  "esac",
  "if command -v markitdown >/dev/null 2>&1; then",
  '  set -- markitdown "$source_path" -o',
  'elif [ "$kind" = pdf ] && command -v pdftotext >/dev/null 2>&1; then',
  '  set -- pdftotext -layout "$source_path"',
  'elif [ "$kind" = pdf ]; then',
  `  exit ${EXIT.extractorsUnavailable}`,
  "else",
  `  exit ${EXIT.markitdownUnavailable}`,
  "fi",
  `work=$(mktemp -d "\${TMPDIR:-/tmp}/player-one-convert.XXXXXXXX") || exit ${EXIT.temporaryDirectoryFailed}`,
  "trap 'rm -rf -- \"$work\"' EXIT",
  "started=$(date +%s)",
  // One BLAS thread and two malloc arenas: onnxruntime's thread per core
  // otherwise grows the address space with the core count. The jail's home is
  // root's, so the converter's caches (onnxruntime's telemetry id, say) go in
  // its working directory and leave with it.
  'HOME="$work" XDG_CACHE_HOME="$work/.cache" OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MALLOC_ARENA_MAX=2 \\',
  '  timeout -k 5 "$wall" nice -n 10 \\',
  '  prlimit --cpu="$cpu:$((cpu + 5))" --as="$memory" --fsize="$output" --nproc="$processes" --core=0 -- \\',
  '  "$@" "$work/out" </dev/null >/dev/null 2>"$work/err"',
  "status=$?",
  // SIGKILL after the clock ran out (a converter that ignored SIGTERM) is still the clock.
  `if [ "$status" -eq 137 ] && [ $(($(date +%s) - started)) -ge "$wall" ]; then exit ${EXIT.timedOut}; fi`,
  // The converter may have replaced its output with a link, to /dev/zero say.
  `if [ -h "$work/out" ]; then exit ${EXIT.outputNotRegular}; fi`,
  "size=0",
  'if [ -f "$work/out" ]; then size=$(stat -c %s -- "$work/out"); fi',
  `if [ "$size" -ge "$output" ] || [ "$status" -eq 153 ]; then exit ${EXIT.outputTooLarge}; fi`,
  "case $status in",
  "  0) ;;",
  `  124) exit ${EXIT.timedOut} ;;`,
  `  137) exit ${EXIT.killed} ;;`,
  `  152) exit ${EXIT.cpuLimit} ;;`,
  `  *) tail -c ${STDERR_TAIL_BYTES} "$work/err" >&2; exit ${EXIT.failed} ;;`,
  "esac",
  `[ -f "$work/out" ] || exit ${EXIT.outputNotRegular}`,
  'head -c "$output" -- "$work/out"',
].join("\n");

export const SANDBOX_CONVERSION_ABORTED = "document_extraction_aborted";

export const SANDBOXED_CONVERSION_REFUSED =
  "document_extraction_refused: this agent is sandboxed, so its documents are converted only inside its sandbox, and this call has no sandbox to convert in";

export const UNREADABLE_REGISTRY_CONVERSION_REFUSED =
  "document_extraction_refused: the agent registry cannot be read, so whether this agent is sandboxed is unknown, and its documents are not converted outside a sandbox until it can be";

function stderrText(result: SandboxBackendCommandResult): string {
  return result.stderr.subarray(-STDERR_TAIL_BYTES).toString("utf8").trim();
}

function conversionError(result: SandboxBackendCommandResult): Error {
  switch (result.code) {
    case EXIT.sourceRefused:
      return new Error("document_extraction_source_refused");
    case EXIT.confinementUnavailable:
      return new Error(
        "document_extraction_refused: the sandbox lacks prlimit, timeout, nice or mktemp, so the document cannot be converted under limits",
      );
    case EXIT.markitdownUnavailable:
      return new Error("document_extraction_runtime_unavailable:markitdown");
    case EXIT.extractorsUnavailable:
      return new Error("document_extraction_runtime_unavailable:markitdown,pdftotext");
    case EXIT.timedOut:
      return new Error("document_extraction_timed_out");
    case EXIT.cpuLimit:
      return new Error("document_extraction_cpu_limit_exceeded");
    case EXIT.killed:
      return new Error("document_extraction_killed:cpu_or_memory_limit");
    case EXIT.outputNotRegular:
      return new Error("document_extraction_failed:output_not_a_regular_file");
    case EXIT.outputTooLarge:
      return new Error("document_extraction_output_too_large");
    case EXIT.temporaryDirectoryFailed:
      return new Error("document_extraction_failed:sandbox_temporary_directory_unavailable");
    default:
      return new Error(`document_extraction_failed:${stderrText(result) || `exit_${result.code}`}`);
  }
}

/** Converts the sandbox file at `sourcePath` to Markdown inside the sandbox and returns the Markdown. */
export async function convertDocumentInSandbox(params: {
  run: SandboxCommandRunner;
  /** The file, as the sandbox sees it. */
  sourcePath: string;
  /** The workspace root, as the sandbox sees it: the file must lie under it. */
  rootPath: string;
  /** With or without its dot. */
  extension: string;
  limits?: SandboxConversionLimits;
  /** The calling run's: an aborted run stops waiting for its conversion. */
  signal?: AbortSignal;
}): Promise<Buffer> {
  const limits = params.limits ?? SANDBOX_CONVERSION_LIMITS;
  const deadline = AbortSignal.timeout(limits.wallSeconds * 1000 + CHANNEL_GRACE_MS);
  let result: SandboxBackendCommandResult;
  try {
    result = await params.run({
      script: SANDBOX_CONVERSION_SCRIPT,
      args: [
        params.sourcePath,
        params.rootPath,
        params.extension.replace(/^\./, "").toLowerCase(),
        String(limits.cpuSeconds),
        String(limits.wallSeconds),
        String(limits.addressSpaceBytes),
        String(limits.outputBytes),
        String(limits.processes),
      ],
      allowFailure: true,
      signal: params.signal ? AbortSignal.any([params.signal, deadline]) : deadline,
      // One byte past the limit is enough to know the reply is too long.
      maxStdoutBytes: limits.outputBytes + 1,
      maxStderrBytes: MAX_CHANNEL_STDERR_BYTES,
    });
  } catch (error) {
    if (isSandboxOutputLimitError(error)) {
      throw new Error(
        error.stream === "stdout"
          ? "document_extraction_output_too_large"
          : "document_extraction_failed:stderr_too_large",
        { cause: error },
      );
    }
    if (params.signal?.aborted) {
      throw new Error(SANDBOX_CONVERSION_ABORTED, { cause: error });
    }
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new Error("document_extraction_timed_out", { cause: error });
    }
    throw new Error(`document_extraction_failed:${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (result.code !== 0) {
    throw conversionError(result);
  }
  if (result.stdout.length > limits.outputBytes) {
    throw new Error("document_extraction_output_too_large");
  }
  return result.stdout;
}
