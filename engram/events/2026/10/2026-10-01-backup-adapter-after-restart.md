> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Backup: the scheduled-task adapter after a restart, and a pull that fails closed

Blocking fix for v0.3.278, lane/bkfix6 ({a80}, 2026-10-01).

- Found live on staging-host at db15c859a: after a gateway restart, until some export or paging call had run, `backup.import.status` failed with "scheduled-task backup adapter is unavailable", and a pull's confirm screen showed only the summary with Start pulling enabled. The adapter was installed only by the export and paging handlers from their call's `context.cron`; the pull's fresh check (`move/target.ts` preflight, through `checkFresh` listing scheduled tasks) read it first.
- Fix: one installer, `installBackupAdapters` (scheduled-task-adapter.ts), called from `buildGatewayCronService` as the gateway builds its cron service, and again when a config reload rebuilds it. The handlers no longer install anything from their context (the `cron` field is gone from the backup gateway's context type).
- Fail closed: a preflight check that throws (space, fresh, passphrase) is a `check_failed` blocker with `detail.check` and `detail.message` (a new `PreviewBlockerCode`, mirrored, worded in the UI and in the backup-move and backup-restore skills). The import's status answers with it, and `confirm` refuses with `check_failed`. The Restore tab keeps Start pulling off until the import's status carries the preview.

## Current retrieval

- an internal note
