import { CLI_COMMAND_NAME, PLAYER_ONE_CLI_LAUNCHER } from "../canon/cli-launcher.js";

function normalizeProcArg(arg: string): string {
  return arg.replaceAll("\\", "/").toLowerCase();
}

export function parseProcCmdline(raw: string): string[] {
  return raw
    .split("\0")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function isGatewayArgv(args: string[], opts?: { allowGatewayBinary?: boolean }): boolean {
  const normalized = args.map(normalizeProcArg);
  if (!normalized.includes("gateway")) {
    return false;
  }

  const entryCandidates = [
    "dist/index.js",
    "dist/entry.js",
    PLAYER_ONE_CLI_LAUNCHER,
    "scripts/run-node.mjs",
    "src/entry.ts",
    "src/index.ts",
  ];
  if (normalized.some((arg) => entryCandidates.some((entry) => arg.endsWith(entry)))) {
    return true;
  }

  const exe = (normalized[0] ?? "").replace(/\.(bat|cmd|exe)$/i, "");
  return (
    exe.endsWith(`/${CLI_COMMAND_NAME}`) ||
    exe === CLI_COMMAND_NAME ||
    (opts?.allowGatewayBinary === true && exe.endsWith("/player-one-gateway"))
  );
}
