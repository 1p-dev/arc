import type { Command } from "commander";
import { messageCommand } from "../../../commands/message.js";
import { danger, setVerbose } from "../../../globals.js";
import { CHANNEL_TARGET_DESCRIPTION } from "../../../infra/outbound/channel-target.js";
import { runGlobalGatewayStopSafely } from "../../../plugins/hook-runner-global.js";
import { defaultRuntime } from "../../../runtime.js";
import { runCommandWithRuntime } from "../../cli-utils.js";
import { createDefaultDeps } from "../../deps.js";
import { ensurePluginRegistryLoaded } from "../../plugin-registry.js";

export type MessageCliHelpers = {
  withMessageBase: (command: Command) => Command;
  withMessageTarget: (command: Command) => Command;
  withRequiredMessageTarget: (command: Command) => Command;
  runMessageAction: (action: string, opts: Record<string, unknown>) => Promise<void>;
};

function normalizeMessageOptions(opts: Record<string, unknown>): Record<string, unknown> {
  const { account, to, target, ...rest } = opts;
  // `--to` is a back-compat alias for `-t/--target` (the canonical recipient flag).
  // `cron edit` historically used `--to`, so accept it here too and fold it into
  // `target` before dispatch (#108 flag divergence, gap G2).
  const resolvedTarget =
    typeof target === "string" && target.trim()
      ? target
      : typeof to === "string" && to.trim()
        ? to
        : typeof target === "string"
          ? target
          : undefined;
  return {
    ...rest,
    target: resolvedTarget,
    accountId: typeof account === "string" ? account : undefined,
  };
}

async function runPluginStopHooks(): Promise<void> {
  await runGlobalGatewayStopSafely({
    event: { reason: "cli message action complete" },
    ctx: {},
    onError: (err) => defaultRuntime.error(danger(`gateway_stop hook failed: ${String(err)}`)),
  });
}

export function createMessageCliHelpers(
  message: Command,
  messageChannelOptions: string,
): MessageCliHelpers {
  const withMessageBase = (command: Command) =>
    command
      .option("--channel <channel>", `Channel: ${messageChannelOptions}`)
      .option("--account <id>", "Channel account id (accountId)")
      .option("--json", "Output result as JSON", false)
      .option("--dry-run", "Print payload and skip sending", false)
      .option("--verbose", "Verbose logging", false);

  const withMessageTarget = (command: Command) =>
    command
      .option("-t, --target <dest>", CHANNEL_TARGET_DESCRIPTION)
      .option("--to <dest>", "Alias for -t/--target (recipient)");
  // We cannot use commander's `requiredOption` here because the recipient may be
  // supplied via either `-t/--target` (canonical) or the `--to` alias. Declare
  // both as plain options and enforce presence in a preAction hook using the same
  // `command.error()` path commander uses for missing required options (gap G2).
  const withRequiredMessageTarget = (command: Command) =>
    command
      .option("-t, --target <dest>", CHANNEL_TARGET_DESCRIPTION)
      .option("--to <dest>", "Alias for -t/--target (recipient)")
      .hook("preAction", (_thisCommand, actionCommand) => {
        const opts = actionCommand.opts();
        if (!opts.target && !opts.to) {
          actionCommand.error(
            "error: required option '-t, --target <dest>' not specified (alias: --to)",
            { exitCode: 1, code: "commander.missingMandatoryOptionValue" },
          );
        }
      });

  const runMessageAction = async (action: string, opts: Record<string, unknown>) => {
    setVerbose(Boolean(opts.verbose));
    ensurePluginRegistryLoaded();
    const deps = createDefaultDeps();
    let failed = false;
    await runCommandWithRuntime(
      defaultRuntime,
      async () => {
        await messageCommand(
          {
            ...normalizeMessageOptions(opts),
            action,
          },
          deps,
          defaultRuntime,
        );
      },
      (err) => {
        failed = true;
        defaultRuntime.error(danger(String(err)));
      },
    );
    await runPluginStopHooks();
    defaultRuntime.exit(failed ? 1 : 0);
  };

  // `message` is only used for `message.help({ error: true })`, keep the
  // command-specific helpers grouped here.
  void message;

  return {
    withMessageBase,
    withMessageTarget,
    withRequiredMessageTarget,
    runMessageAction,
  };
}
