import type { Command } from "commander";
import { readBestEffortConfig } from "../config/config.js";
import { defaultRuntime } from "../runtime.js";
import { theme } from "../terminal/theme.js";
import { runCommandWithRuntime } from "./cli-utils.js";
import { callGatewayCli, gatewayCallOpts, type GatewayRpcOpts } from "./gateway-cli/call.js";

/**
 * Fault-injection CLI (W5): a 1:1 mapping onto the ADMIN-gated faults.* RPCs.
 * All state lives in the RUNNING runtime's memory, so every subcommand is a
 * runtime call -- there is nothing local to read or write, and a runtime
 * restart clears every fault by construction.
 *
 * Design of record: private-repo/1p/plans/single-source-of-truth/sections/09-fault-injection.md
 * section 6.
 */

type FaultsRpcOpts = GatewayRpcOpts & {
  provider?: string;
  account?: string;
  model?: string;
};

function runFaultsCommand(action: () => Promise<void>) {
  return runCommandWithRuntime(defaultRuntime, action, (err) => {
    defaultRuntime.error(String(err));
    defaultRuntime.exit(1);
  });
}

const entityOpts = (cmd: Command) =>
  cmd
    .option("--provider <id>", "Target a whole provider (e.g. anthropic)")
    .option("--account <profileId>", "Target one account row (e.g. anthropic:work)")
    .option("--model <modelId>", "Target one model (e.g. anthropic/claude-fable-5-1)");

function parseEntityOpts(opts: FaultsRpcOpts): Record<string, unknown> | null {
  const chosen = [opts.provider, opts.account, opts.model].filter(Boolean);
  if (chosen.length !== 1) {
    return null;
  }
  if (opts.provider) {
    return { kind: "provider", provider: opts.provider };
  }
  if (opts.account) {
    return { kind: "account", profileId: opts.account };
  }
  return { kind: "model", modelId: opts.model };
}

type FaultRow = {
  id: string;
  entity: { kind: string; provider?: string; profileId?: string; modelId?: string };
  state: string;
  reason: string;
  expiresAt: number;
  ended?: string;
  endedAt?: number;
};

function entityLabel(entity: FaultRow["entity"]): string {
  return entity.provider ?? entity.profileId ?? entity.modelId ?? entity.kind;
}

function describeFault(row: FaultRow, now: number): string {
  const remaining = Math.max(0, Math.round((row.expiresAt - now) / 1000));
  const tail = row.ended ? theme.muted(row.ended) : theme.muted(`${remaining}s left`);
  return `${row.id}  ${row.state}  ${entityLabel(row.entity)}  ${tail}  ${theme.muted(row.reason)}`;
}

export function registerFaultsCli(program: Command) {
  const faults = program
    .command("faults")
    .description("Inject temporary provider/account/model failure states (admin drill tooling)");

  entityOpts(
    gatewayCallOpts(
      faults
        .command("set")
        .description("Set a canonical failure state on one entity (in-memory, TTL-bound)")
        .argument("<state>", "Canonical state, e.g. overloaded, auth, signed_out, unavailable")
        .requiredOption("--reason <text>", "Why this drill is running (logged, required)")
        .option("--ttl <seconds>", "Time to live in seconds (default 900, max 86400)")
        .action(async (state: string, opts: FaultsRpcOpts & { reason: string; ttl?: string }) => {
          await runFaultsCommand(async () => {
            const entity = parseEntityOpts(opts);
            if (!entity) {
              throw new Error("name exactly one target: --provider, --account or --model");
            }
            const config = await readBestEffortConfig();
            const result = (await callGatewayCli(
              "faults.set",
              { ...opts, config },
              {
                entity,
                state,
                reason: opts.reason,
                ...(opts.ttl ? { ttlSeconds: Number(opts.ttl) } : {}),
              },
            )) as { fault: FaultRow & { maskCheck: { status: string; by?: string } } };
            if (opts.json) {
              defaultRuntime.writeJson(result);
              return;
            }
            const fault = result.fault;
            defaultRuntime.log(`${theme.heading("Fault set")}: ${describeFault(fault, Date.now())}`);
            if (fault.maskCheck.status === "masked") {
              defaultRuntime.log(
                theme.warn(
                  `MASKED by ${fault.maskCheck.by}: the entity is durably disabled, so this drill exercises nothing until the disable lifts.`,
                ),
              );
            }
          });
        }),
    ),
  );

  entityOpts(
    gatewayCallOpts(
      faults
        .command("clear")
        .description("Clear one fault by id or entity, or every fault with --all")
        .option("--id <faultId>", "Clear one fault by id")
        .option("--all", "Clear every active fault", false)
        .action(async (opts: FaultsRpcOpts & { id?: string; all?: boolean }) => {
          await runFaultsCommand(async () => {
            const entity = parseEntityOpts(opts);
            if (!opts.id && !entity && !opts.all) {
              throw new Error("name a target: --id, --provider/--account/--model, or --all");
            }
            const config = await readBestEffortConfig();
            const result = (await callGatewayCli(
              "faults.clear",
              { ...opts, config },
              opts.all ? { all: true } : opts.id ? { id: opts.id } : { entity },
            )) as { cleared: FaultRow[] };
            if (opts.json) {
              defaultRuntime.writeJson(result);
              return;
            }
            if (result.cleared.length === 0) {
              defaultRuntime.log("No matching fault.");
              return;
            }
            const now = Date.now();
            for (const row of result.cleared) {
              defaultRuntime.log(`${theme.heading("Cleared")}: ${describeFault(row, now)}`);
            }
          });
        }),
    ),
  );

  gatewayCallOpts(
    faults
      .command("list")
      .description("Show active faults and the last few that ended")
      .action(async (opts: FaultsRpcOpts) => {
        await runFaultsCommand(async () => {
          const config = await readBestEffortConfig();
          const result = (await callGatewayCli("faults.list", { ...opts, config }, {})) as {
            faults: FaultRow[];
            recent: FaultRow[];
            now: number;
          };
          if (opts.json) {
            defaultRuntime.writeJson(result);
            return;
          }
          if (result.faults.length === 0) {
            defaultRuntime.log("No active faults.");
          } else {
            defaultRuntime.log(theme.heading(`Active (${result.faults.length})`));
            for (const row of result.faults) {
              defaultRuntime.log(describeFault(row, result.now));
            }
          }
          if (result.recent.length > 0) {
            defaultRuntime.log(theme.heading(`Recently ended (${result.recent.length})`));
            for (const row of result.recent) {
              defaultRuntime.log(describeFault(row, result.now));
            }
          }
        });
      }),
  );
}
