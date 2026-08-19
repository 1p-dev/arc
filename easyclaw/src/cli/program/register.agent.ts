import type { Command } from "commander";
import { agentCliCommand } from "../../commands/agent-via-gateway.js";
import {
  agentsAddCommand,
  agentsBindingsCommand,
  agentsBindCommand,
  agentsDeleteCommand,
  agentsListCommand,
  agentsListDeliveryCommand,
  agentsPinDeliveryCommand,
  agentsUnpinDeliveryCommand,
  agentsUnbindCommand,
} from "../../commands/agents.js";
import { isConfigWriteConflictError } from "../../config/config.js";
import { setVerbose } from "../../globals.js";
import { defaultRuntime, type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { formatDocsLink } from "../../terminal/links.js";
import { theme } from "../../terminal/theme.js";
import { runCommandWithRuntime } from "../cli-utils.js";
import { hasExplicitOptions } from "../command-options.js";
import { createDefaultDeps } from "../deps.js";
import { formatHelpExamples } from "../help-format.js";
import { collectOption } from "./helpers.js";

function reportAgentCommandError(error: unknown, json: boolean, runtime: RuntimeEnv): void {
  if (!isConfigWriteConflictError(error)) {
    runtime.error(String(error));
    runtime.exit(1);
    return;
  }

  const errorMessage = "Config changed while updating agents.";
  const retryHint = "Reload the config and retry.";
  if (json) {
    writeRuntimeJson(runtime, { ok: false, error: errorMessage, hints: [retryHint] });
  } else {
    runtime.error(errorMessage);
    runtime.error(retryHint);
  }
  runtime.exit(1);
}

export function registerAgentCommands(program: Command, args: { agentChannelOptions: string }) {
  program
    .command("agent")
    .description("Run an agent turn via the Gateway (use --local for embedded)")
    .requiredOption("-m, --message <text>", "Message body for the agent")
    .option("-t, --to <number>", "Recipient number in E.164 used to derive the session key")
    .option("--session-id <id>", "Use an explicit session id")
    .option("--agent <id>", "Agent id (overrides routing bindings)")
    .option(
      "--thinking <level>",
      "Thinking level: off | minimal | low | medium | high | xhigh | max",
    )
    .option("--verbose <on|off>", "Persist agent verbose level for the session")
    .option(
      "--channel <channel>",
      `Delivery channel: ${args.agentChannelOptions} (omit to use the main session channel)`,
    )
    .option("--reply-to <target>", "Delivery target override (separate from session routing)")
    .option("--reply-channel <channel>", "Delivery channel override (separate from routing)")
    .option("--reply-account <id>", "Delivery account id override")
    .option(
      "--local",
      "Run the embedded agent locally (requires model provider API keys in your shell)",
      false,
    )
    .option("--deliver", "Send the agent's reply back to the selected channel", false)
    .option("--json", "Output result as JSON", false)
    .option(
      "--timeout <seconds>",
      "Override agent command timeout (seconds, default 600 or config value)",
    )
    .addHelpText(
      "after",
      () =>
        `
${theme.heading("Examples:")}
${formatHelpExamples([
  ['openclaw agent --to +15555550123 --message "status update"', "Start a new session."],
  ['openclaw agent --agent ops --message "Summarize logs"', "Use a specific agent."],
  [
    'openclaw agent --session-id 1234 --message "Summarize inbox" --thinking medium',
    "Target a session with explicit thinking level.",
  ],
  [
    'openclaw agent --to +15555550123 --message "Trace logs" --verbose on --json',
    "Enable verbose logging and JSON output.",
  ],
  ['openclaw agent --to +15555550123 --message "Summon reply" --deliver', "Deliver reply."],
  [
    'openclaw agent --agent ops --message "Generate report" --deliver --reply-channel slack --reply-to "#reports"',
    "Send reply to a different channel/target.",
  ],
])}

${theme.muted("Docs:")} ${formatDocsLink("/cli/agent", "docs.openclaw.ai/cli/agent")}`,
    )
    .action(async (opts) => {
      const verboseLevel = typeof opts.verbose === "string" ? opts.verbose.toLowerCase() : "";
      setVerbose(verboseLevel === "on");
      // Build default deps (keeps parity with other commands; future-proofing).
      const deps = createDefaultDeps();
      await runCommandWithRuntime(defaultRuntime, async () => {
        await agentCliCommand(opts, defaultRuntime, deps);
      });
    });

  const agents = program
    .command("agents")
    .description("Manage isolated agents (workspaces + auth + routing)")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/agents", "docs.openclaw.ai/cli/agents")}\n`,
    );

  agents
    .command("list")
    .description("List configured agents")
    .option("--json", "Output JSON instead of text", false)
    .option("--bindings", "Include routing bindings", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await agentsListCommand(
          { json: Boolean(opts.json), bindings: Boolean(opts.bindings) },
          defaultRuntime,
        );
      });
    });

  agents
    .command("bindings")
    .description("List routing bindings")
    .option("--agent <id>", "Filter by agent id")
    .option("--json", "Output JSON instead of text", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await agentsBindingsCommand(
          {
            agent: opts.agent as string | undefined,
            json: Boolean(opts.json),
          },
          defaultRuntime,
        );
      });
    });

  agents
    .command("bind")
    .description("Add routing bindings for an agent")
    .option("--agent <id>", "Agent id (defaults to current default agent)")
    .option(
      "--bind <channel[:accountId]>",
      "Binding to add (repeatable). If omitted, accountId is resolved by channel defaults/hooks.",
      collectOption,
      [],
    )
    .option("--json", "Output JSON summary", false)
    .action(async (opts) => {
      await runCommandWithRuntime(
        defaultRuntime,
        async () => {
          await agentsBindCommand(
            {
              agent: opts.agent as string | undefined,
              bind: Array.isArray(opts.bind) ? (opts.bind as string[]) : undefined,
              json: Boolean(opts.json),
            },
            defaultRuntime,
          );
        },
        (error) => reportAgentCommandError(error, Boolean(opts.json), defaultRuntime),
      );
    });

  agents
    .command("unbind")
    .description("Remove routing bindings for an agent")
    .option("--agent <id>", "Agent id (defaults to current default agent)")
    .option("--bind <channel[:accountId]>", "Binding to remove (repeatable)", collectOption, [])
    .option("--all", "Remove all bindings for this agent", false)
    .option("--json", "Output JSON summary", false)
    .action(async (opts) => {
      await runCommandWithRuntime(
        defaultRuntime,
        async () => {
          await agentsUnbindCommand(
            {
              agent: opts.agent as string | undefined,
              bind: Array.isArray(opts.bind) ? (opts.bind as string[]) : undefined,
              all: Boolean(opts.all),
              json: Boolean(opts.json),
            },
            defaultRuntime,
          );
        },
        (error) => reportAgentCommandError(error, Boolean(opts.json), defaultRuntime),
      );
    });

  agents
    .command("pin-delivery")
    .description("Pin a chat's outbound destination to a channel recipient")
    .requiredOption("--session <key>", "Session key of the chat to pin")
    .requiredOption("--channel <id>", "Channel to deliver through (e.g. telegram)")
    .requiredOption("--to <recipient>", "Provider recipient id")
    .option("--account <id>", "Channel account id")
    .option("--thread <id>", "Thread id")
    .option("--json", "Output JSON summary", false)
    .action(async (opts) => {
      await runCommandWithRuntime(
        defaultRuntime,
        async () => {
          await agentsPinDeliveryCommand(
            {
              session: opts.session as string | undefined,
              channel: opts.channel as string | undefined,
              to: opts.to as string | undefined,
              account: opts.account as string | undefined,
              thread: opts.thread as string | undefined,
              json: Boolean(opts.json),
            },
            defaultRuntime,
          );
        },
        (error) => reportAgentCommandError(error, Boolean(opts.json), defaultRuntime),
      );
    });

  agents
    .command("unpin-delivery")
    .description("Remove a chat's pinned outbound destination")
    .requiredOption("--session <key>", "Session key of the chat to unpin")
    .option("--json", "Output JSON summary", false)
    .action(async (opts) => {
      await runCommandWithRuntime(
        defaultRuntime,
        async () => {
          await agentsUnpinDeliveryCommand(
            { session: opts.session as string | undefined, json: Boolean(opts.json) },
            defaultRuntime,
          );
        },
        (error) => reportAgentCommandError(error, Boolean(opts.json), defaultRuntime),
      );
    });

  agents
    .command("list-delivery")
    .description("List pinned outbound destinations")
    .option("--json", "Output JSON summary", false)
    .action(async (opts) => {
      await runCommandWithRuntime(
        defaultRuntime,
        async () => {
          await agentsListDeliveryCommand({ json: Boolean(opts.json) }, defaultRuntime);
        },
        (error) => reportAgentCommandError(error, Boolean(opts.json), defaultRuntime),
      );
    });

  agents
    .command("add [name]")
    .description("Add a new isolated agent")
    .option("--workspace <dir>", "Workspace directory for the new agent")
    .option("--model <id>", "Model id for this agent")
    .option("--agent-dir <dir>", "Agent state directory for this agent")
    .option("--bind <channel[:accountId]>", "Route channel binding (repeatable)", collectOption, [])
    .option("--non-interactive", "Disable prompts; requires --workspace", false)
    .option("--json", "Output JSON summary", false)
    .action(async (name, opts, command) => {
      await runCommandWithRuntime(
        defaultRuntime,
        async () => {
          const hasFlags = hasExplicitOptions(command, [
            "workspace",
            "model",
            "agentDir",
            "bind",
            "nonInteractive",
          ]);
          await agentsAddCommand(
            {
              name: typeof name === "string" ? name : undefined,
              workspace: opts.workspace as string | undefined,
              model: opts.model as string | undefined,
              agentDir: opts.agentDir as string | undefined,
              bind: Array.isArray(opts.bind) ? (opts.bind as string[]) : undefined,
              nonInteractive: Boolean(opts.nonInteractive),
              json: Boolean(opts.json),
            },
            defaultRuntime,
            { hasFlags },
          );
        },
        (error) => reportAgentCommandError(error, Boolean(opts.json), defaultRuntime),
      );
    });

  agents
    .command("delete <id>")
    .description("Delete an agent and prune workspace/state")
    .option("--force", "Skip confirmation", false)
    .option("--json", "Output JSON summary", false)
    .action(async (id, opts) => {
      await runCommandWithRuntime(
        defaultRuntime,
        async () => {
          await agentsDeleteCommand(
            {
              id: String(id),
              force: Boolean(opts.force),
              json: Boolean(opts.json),
            },
            defaultRuntime,
          );
        },
        (error) => reportAgentCommandError(error, Boolean(opts.json), defaultRuntime),
      );
    });

  agents.action(async () => {
    await runCommandWithRuntime(defaultRuntime, async () => {
      await agentsListCommand({}, defaultRuntime);
    });
  });
}
