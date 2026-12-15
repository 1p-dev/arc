/**
 * A short Node process on a paired computer, run through its Sidekick transport, for what the gateway cannot do there
 * itself: make a harness agent's folder (`remote-home.ts`), or write files of Arc's for a harness
 * (`remote-folder.ts`). Its command line holds a fixed script and checked words only, never a secret, model text or a
 * person's text (lane E's review, item 13); anything larger goes on its stdin. Its answer is what it prints, bounded.
 */

import type { AcpTransport } from "./transport.js";

const DEFAULT_TIMEOUT_MS = 60_000;

export type ComputerNodeScriptResult = { code: number | null; answer: string; stderr?: string };

async function readAll(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("the computer answered with more than it was asked for");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Runs `<node> -e <script> <args...>` in `cwd` on the computer, with `input` on its stdin; answers its exit and output.
 * The place (`place/`) names the Node and the folder: neither is assumed here.
 */
export async function runComputerNodeScript(params: {
  transport: AcpTransport;
  node: string;
  script: string;
  args: readonly string[];
  cwd?: string;
  input?: Uint8Array;
  maxAnswerBytes: number;
  timeoutMs?: number;
}): Promise<ComputerNodeScriptResult> {
  return await runComputerCommand({ ...params, command: params.node, args: ["-e", params.script, ...params.args] });
}

/**
 * Runs one fixed command on the computer, as the account Sidekick runs as and in its environment, never through a
 * shell: a harness's own short command (`computer-cli.ts`: the look for its CLI). The same rule holds for its words
 * as for a script's: fixed or checked, never a secret, model text or a person's text.
 */
export async function runComputerCommand(params: {
  transport: AcpTransport;
  command: string;
  args: readonly string[];
  /** Where it runs: the place's choice (`place/`); omitted on Windows before the home is known. */
  cwd?: string;
  /** Non-secret environment variables merged into the command's launch on the computer. */
  env?: Readonly<Record<string, string>>;
  input?: Uint8Array;
  maxAnswerBytes: number;
  timeoutMs?: number;
}): Promise<ComputerNodeScriptResult> {
  const channel = await params.transport.open({
    command: params.command,
    args: [...params.args],
    env: params.env ? { ...params.env } : {},
    ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
  });
  const timer = setTimeout(() => void channel.stop(), params.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const writer = channel.stdin.getWriter();
    if (params.input) {
      await writer.write(params.input).catch(() => {});
    }
    await writer.close().catch(() => {});
    const [answer, code] = await Promise.all([readAll(channel.stdout, params.maxAnswerBytes), channel.exited]);
    const stderr = channel.stderrTail?.().trim();
    return { code, answer, ...(stderr ? { stderr } : {}) };
  } finally {
    clearTimeout(timer);
    await channel.stop().catch(() => {});
  }
}
