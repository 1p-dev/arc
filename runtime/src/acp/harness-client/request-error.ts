/**
 * Leaf error class for failed harness adapter or Sidekick place requests.
 * Kept separate from `connection.ts` so place helpers (`sidekick-posix-place.ts`,
 * `sidekick-windows-place.ts`, `remote-*.ts`) do not pull in the ACP/MCP server
 * graph (and its search/memory modules) onto gateway RPC paths such as `usage.status`.
 */
export class HarnessRequestError extends Error {
  readonly stderr?: string;
  readonly rpcCode?: number;
  readonly rpcData?: unknown;
  constructor(message: string, details: { cause: unknown; stderr?: string; rpcCode?: number; rpcData?: unknown }) {
    super(message, { cause: details.cause });
    this.name = "HarnessRequestError";
    this.stderr = details.stderr;
    this.rpcCode = details.rpcCode;
    this.rpcData = details.rpcData;
  }
}
