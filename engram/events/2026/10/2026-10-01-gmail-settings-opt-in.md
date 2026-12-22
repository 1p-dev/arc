> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Opt-in Gmail settings on the Google Workspace connection (2026-10-01)

Lane `{gmailset}` for orchestrator `{a80}`, on `lane/gmailset`. Operator ruling of 2026-10-01: add an opt-in "Gmail settings" choice so agents can manage Gmail filters, adding `gmail.settings.basic` only, never `gmail.settings.sharing`.

## Why reconnecting could not fix it

Gmail read/write is `gmail.modify`, and Google refuses every write under `users.settings` to it. `users.settings.filters.create` and `delete` and `users.settings.updateVacation` accept only `gmail.settings.basic`. Reads (`filters.list`, `filters.get`, `getVacation`, `getImap` and the other getters) accept `gmail.readonly`, `gmail.modify` or `gmail.settings.basic`, so they work on any Gmail connection. Gmail has no filter update method: a change is create-new then delete-old. Forwarding, auto-forwarding, delegates and send-as create, delete and verify need `gmail.settings.sharing`, which Player One does not request.

## What was built

- **One owner.** `runtime/src/connections/google-workspace-config.ts` owns the option as `GMAIL_SETTINGS` (option id `gmailSettings`, capability id `gmail-settings`, label, form note, scope). `googleWorkspaceScopes(options)` is the only scope derivation; `grantedGoogleWorkspaceAccess(scopes, capability)` is the only "what does this grant cover" rule, read by both the use check and status. The readonly/readwrite table is unchanged; with the option off the requested scopes are byte-identical to before, and the intent row stores `{services, access}` exactly as before (`gmailSettings: true` is written only when on).
- **Validation.** `gmailSettings` must be a boolean; `null` (an unanswered optional `confirm` field from `user_prompt`) and absence mean off. On requires Gmail selected with `readwrite` access, otherwise `requirements` and `start` throw "Gmail settings needs Gmail selected with read and write access". Service names are checked with `Object.hasOwn`, so `constructor` and other prototype keys no longer pass (`in` let them through, in both the options normaliser and the exec command parser).
- **Form.** The manifest's options step gains a fifth field: `confirm`, id `gmailSettings`, not required, "Turn on" / "Leave off", label "Gmail settings: filters and vacation reply", note "Filters can archive, delete or relabel incoming mail. Off unless you turn it on; needs Gmail with read and write access." The UI needed no code change: `UserPromptCard` already renders `confirm` and sends `true`, `false` or `null`. The manifest also lists a `gmail-settings` capability (access `readwrite`).
- **Tool.** `connections` gains a top-level boolean `gmailSettings`, merged into `options` like `services` and `access`.
- **Use check.** `parseGoogleWorkspaceApiCommand` classes a read/write `gws gmail users settings ...` command as capability `gmail-settings` (same Gmail host and paths), and Gmail's settings getters are now read-only methods. `authorizeUse` then refuses before spawn when the grant lacks the settings scope, with a `PlatformRefusalError` that names the remedy (ask the operator; `connections start` with the same `connectionRef` and `{"services":["gmail"],"access":"readwrite","gmailSettings":true}`). The other missing-grant refusals became `PlatformRefusalError` too, with the same sentence plus a remedy, so they no longer read as faults or trigger the save_memory nudge.
- **Status.** `connections status` with a credential or connection reference now returns `capabilities`: one row per service plus `gmail-settings`, each `readwrite`, `readonly` or `none`, derived from the stored oauth-bundle `scopes`. An unreadable bundle omits the rows rather than failing status. An intent status and the `connection-status` card carry `gmailSettings: true` when it was requested.
- **Existing connections.** Turning it on is ordinary consent expansion: `start` with the connected item's ref. The authorisation URL already sends `include_granted_scopes=true` and `prompt=consent`, so Google returns the earlier grant plus the new scope, and the callback replaces the same Vault item only when every requested scope came back. If the operator unticks the new permission on Google's granular consent screen, the intent fails with `missing_scopes` and the previous bundle stays.
- **Data Access.** Google's consent-screen guide: "you only need to list scopes for apps used by people outside your Google Workspace organization". The router skill's step 5 now says an Internal app can skip the Data Access page, and to keep the list complete only if the administrator chose to fill it.
- **Skills.** `google-workspace` (router): the opt-in in setup, `options:{services,access,gmailSettings}`, the `capabilities` status rows, and how to turn it on for an existing connection. `gws-gmail` 1.1.0: a "Filters and the vacation reply" section. `gws-shared` 1.2.12: refusals and insufficient-scope errors repeat on retry; ask for the missing access; only the owner's main agent has `connections`.

## Tests

Runtime: `google-workspace-config.test.ts` (new), `google-workspace.ui-fixture.test.ts` (new; pins `ui/src/test/fixtures/google-workspace-options-step.json`, regenerate with `UPDATE_UI_FIXTURE=1`), `google-workspace-runtime.test.ts`, `service.test.ts`, `bash-tools.exec.vault-runtime.test.ts`. Platform: `google-workspace-connection.test.ts` (start output, intent row, status granted vs missing, declined and accepted re-consent on an existing connection), `connections-tool.test.ts`, `google-workspace-skill.test.ts`. UI: `google-workspace-options-form.test.tsx`. Run against the pre-change source, 17 runtime and 4 platform tests failed; the "stores exactly the old options when off" guard passes on both, by design.

UI test gotcha (recorded in the `testing-isolation` dev-skill): `UserPromptCard` keeps drafts (answers, page, skipped fields) and submissions in module state keyed by `toolCallId`, so several renders in one file must each use their own ids, or the second render resumes the first one's page and answers.

Not verified live: no OAuth flow was run against Google.

## Current retrieval

- an internal note
