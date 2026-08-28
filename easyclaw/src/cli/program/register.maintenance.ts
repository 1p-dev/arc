import type { Command } from "commander";
import { dashboardCommand } from "../../commands/dashboard.js";
import { resetCommand } from "../../commands/reset.js";
import { uninstallCommand } from "../../commands/uninstall.js";
import { defaultRuntime } from "../../runtime.js";
import { formatDocsLink } from "../../terminal/links.js";
import { theme } from "../../terminal/theme.js";
import { runCommandWithRuntime } from "../cli-utils.js";

export function registerMaintenanceCommands(program: Command) {
  // DISABLED. Doctor's checks and repairs assume a self-hosted single-tenant machine and
  // rewrite config, service units, cron storage and state layout on that assumption. Those
  // assumptions no longer describe this system, so its repairs damage instances rather than
  // fix them: one unattended `doctor --non-interactive` built a second, empty state tree
  // beside a live tenant's real one, taking the instance down. The command stays registered
  // so it reports why rather than looking like a broken install. Do not re-wire it to
  // `doctorCommand` without re-auditing every write path that command still performs.
  //
  // The one thing it still does is READ-ONLY: list the files sitting where the platform's
  // layout says nothing should be (config/stray-state-files.ts), so an operator can act on
  // them. It changes nothing.
  program
    .command("doctor")
    .description("Disabled: health checks are handled by the platform")
    .action(() => {
      runCommandWithRuntime(defaultRuntime, async () => {
        defaultRuntime.log(
          theme.warn(
            "openclaw doctor is disabled.\n" +
              "Its checks and repairs assume a self-hosted single-tenant install and are " +
              "out of date with how this system manages config, state and services. " +
              "Running them can damage an instance.\n" +
              "Use the platform's own tooling, or report the problem to support.",
          ),
        );
        const { formatStrayStateFilesReport, listStrayStateFiles } =
          await import("../../config/stray-state-files.js");
        defaultRuntime.log(formatStrayStateFilesReport(listStrayStateFiles()));
      });
    });

  program
    .command("dashboard")
    .description("Open the Control UI with your current token")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/dashboard", "docs.openclaw.ai/cli/dashboard")}\n`,
    )
    .option("--no-open", "Print URL but do not launch a browser")
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await dashboardCommand(defaultRuntime, {
          noOpen: opts.open === false,
        });
      });
    });

  program
    .command("reset")
    .description("Reset local config/state (keeps the CLI installed)")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/reset", "docs.openclaw.ai/cli/reset")}\n`,
    )
    .option("--scope <scope>", "config|config+creds+sessions|full (default: interactive prompt)")
    .option("--yes", "Skip confirmation prompts", false)
    .option("--non-interactive", "Disable prompts (requires --scope + --yes)", false)
    .option("--dry-run", "Print actions without removing files", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await resetCommand(defaultRuntime, {
          scope: opts.scope,
          yes: Boolean(opts.yes),
          nonInteractive: Boolean(opts.nonInteractive),
          dryRun: Boolean(opts.dryRun),
        });
      });
    });

  program
    .command("uninstall")
    .description("Uninstall the gateway service + local data (CLI remains)")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/uninstall", "docs.openclaw.ai/cli/uninstall")}\n`,
    )
    .option("--service", "Remove the gateway service", false)
    .option("--state", "Remove state + config", false)
    .option("--workspace", "Remove workspace dirs", false)
    .option("--app", "Remove the macOS app", false)
    .option("--all", "Remove service + state + workspace + app", false)
    .option("--yes", "Skip confirmation prompts", false)
    .option("--non-interactive", "Disable prompts (requires --yes)", false)
    .option("--dry-run", "Print actions without removing files", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await uninstallCommand(defaultRuntime, {
          service: Boolean(opts.service),
          state: Boolean(opts.state),
          workspace: Boolean(opts.workspace),
          app: Boolean(opts.app),
          all: Boolean(opts.all),
          yes: Boolean(opts.yes),
          nonInteractive: Boolean(opts.nonInteractive),
          dryRun: Boolean(opts.dryRun),
        });
      });
    });
}
