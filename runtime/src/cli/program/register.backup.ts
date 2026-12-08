import type { Command } from "commander";
import { backupExportCommand, backupExportStatusCommand, backupMoveCodeCommand } from "../../commands/backup-export.js";
import { backupVerifyCommand } from "../../commands/backup-verify.js";
import { backupCreateCommand } from "../../commands/backup.js";
import { defaultRuntime } from "../../runtime.js";
import { theme } from "../../terminal/theme.js";
import { runCommandWithRuntime } from "../cli-utils.js";
import { formatHelpExamples } from "../help-format.js";

export function registerBackupCommand(program: Command) {
  const backup = program.command("backup").description("Create and verify local backup archives for Player One state");

  backup
    .command("create")
    .description("Write a backup archive for config, credentials, sessions, and workspaces")
    .option("--output <path>", "Archive path or destination directory")
    .option("--json", "Output JSON", false)
    .option("--dry-run", "Print the backup plan without writing the archive", false)
    .option("--verify", "Verify the archive after writing it", false)
    .option("--only-config", "Back up only the active JSON config file", false)
    .option("--no-include-workspace", "Exclude workspace directories from the backup")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["1p backup create", "Create a timestamped backup in the current directory."],
          ["1p backup create --output ~/Backups", "Write the archive into an existing backup directory."],
          ["1p backup create --dry-run --json", "Preview the archive plan without writing any files."],
          ["1p backup create --verify", "Create the archive and immediately validate its manifest and payload layout."],
          ["1p backup create --no-include-workspace", "Back up state/config without agent workspace files."],
          ["1p backup create --only-config", "Back up only the active JSON config file."],
        ])}`,
    )
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await backupCreateCommand(defaultRuntime, {
          output: opts.output as string | undefined,
          json: Boolean(opts.json),
          dryRun: Boolean(opts.dryRun),
          verify: Boolean(opts.verify),
          onlyConfig: Boolean(opts.onlyConfig),
          includeWorkspace: opts.includeWorkspace as boolean,
        });
      });
    });

  backup
    .command("verify <archive>")
    .description("Validate a backup archive and its embedded manifest")
    .option("--json", "Output JSON", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          [
            "1p backup verify ./2026-03-09T00-00-00.000Z-player-one-backup.tar.gz",
            "Check that the archive structure and manifest are intact.",
          ],
          ["1p backup verify ~/Backups/latest.tar.gz --json", "Emit machine-readable verification output."],
        ])}`,
    )
    .action(async (archive, opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await backupVerifyCommand(defaultRuntime, {
          archive: archive as string,
          json: Boolean(opts.json),
        });
      });
    });

  const exportCmd = backup
    .command("export")
    .description("Export a backup through the local gateway (codes stored in Vault, never printed)")
    .option("--secrets", "Include secrets and credentials (unlock code stored in Vault)", false)
    .option("--for <target>", 'Destination kind: "move" or "file"')
    .option("--out <dir>", "Owner-only (0700) destination directory for --for file parts")
    .option("--wait", "Wait until the export and delivery finish", false)
    .option("--json", "Output JSON (never prints secret values or download links)", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          [
            "1p backup export --secrets --for move --wait",
            "Prepare a full backup with secrets for a move; codes go straight to Vault.",
          ],
          [
            "1p backup export --secrets --for file --out ~/backup-parts --wait",
            "Write encrypted mode-600 parts into a 0700 folder; unlock code goes to Vault.",
          ],
          ["1p backup export status <id> --wait", "Follow an export until it finishes."],
        ])}`,
    )
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await backupExportCommand(defaultRuntime, {
          secrets: Boolean(opts.secrets),
          for: opts.for as string | undefined,
          out: opts.out as string | undefined,
          wait: Boolean(opts.wait),
          json: Boolean(opts.json),
        });
      });
    });

  exportCmd
    .command("status <id>")
    .description("Show the status of a backup export")
    .option("--wait", "Wait until the export settles", false)
    .option("--json", "Output JSON", false)
    .action(async (id, opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await backupExportStatusCommand(defaultRuntime, {
          exportId: id as string,
          wait: Boolean(opts.wait),
          json: Boolean(opts.json),
        });
      });
    });

  backup
    .command("move-code <id>")
    .description("Issue a 1-hour move code for an export straight into the operator Vault (never printed)")
    .option("--json", "Output JSON (Vault ref and title only)", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["1p backup move-code <exportId>", "Issue a move code into the operator Vault and print its item title."],
        ])}`,
    )
    .action(async (id, opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        await backupMoveCodeCommand(defaultRuntime, {
          exportId: id as string,
          json: Boolean(opts.json),
        });
      });
    });
}
