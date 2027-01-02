/**
 * Refusal or fault? One owner for the distinction, for every consumer of it.
 *
 * A tool call can end badly in two quite different ways, and the platform must
 * not treat them alike.
 *
 * A FAULT is something going wrong: a thrown bug, a timeout, an `UNAVAILABLE`.
 * It belongs at error level in the journal, and it is the shape the agent has
 * something to learn from.
 *
 * A REFUSAL is the platform doing its job: an `INVALID_REQUEST` on arguments
 * that are not askable, a coded guard (`owner_only`, `kind_use_only`,
 * `access_denied`, `not_found`), a tool this agent's policy does not include,
 * or a name that is not a tool at all. The answer is correct, the sentence
 * already carries the remedy, and nothing about it is a defect to record.
 *
 * The log level took this distinction first (0.3.208, after an honest refusal
 * read as a fault in an tenant-1a2b3c4e census, twice). The 0.3.208 shakedown then
 * found the other consumer had never been told: the save_memory nudge -- the
 * "distil the failure ... call save_memory" banner -- fired on the Vault's
 * `kind_use_only` refusal, on a `tools_load` `owner_only`, on a
 * `channel_pairing` INVALID_REQUEST and on a name that is not a tool
 * (abnormality 2), pointing the agent at a durable memory write every time the
 * platform answered correctly. Two 0.3.206 coordinator notes came from exactly
 * that.
 *
 * So the vocabulary lives here once and both read it.
 */

import { ErrorCodes } from "../../gateway/protocol/schema/error-codes.js";

/**
 * Did the gateway refuse the ARGUMENTS rather than fail at the work?
 *
 * `INVALID_REQUEST` is the runtime's answer to a caller who asked for something
 * that is not askable -- `channel_pairing` with `channel: "telegram"` on a
 * tenant configured for WhatsApp and Discord answers
 * `Invalid channel: telegram (expected one of: whatsapp, discord)`. The
 * sentence is correct and the tool behaved correctly; only the model's argument
 * was wrong.
 *
 * `gatewayCode` is how a refusal's code reaches a caller (`gateway/client.ts`,
 * `gateway/server-plugins.ts`), read structurally because the error class it
 * rides on is not exported.
 */
export function isGatewayInvalidRequestRefusal(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  return (err as { gatewayCode?: unknown }).gatewayCode === ErrorCodes.INVALID_REQUEST;
}

/**
 * The field the tool-execution boundary stamps on a refusal's result envelope.
 *
 * A thrown gateway refusal is flattened to `{status:"error", tool, error:
 * <sentence>}` before any downstream reader sees it, and the `gatewayCode` the
 * classifier above reads does not survive that. Carrying the verdict on the
 * envelope is what lets a reader that never sees the thrown error -- the
 * save_memory nudge -- reuse the same classification rather than re-deriving it
 * from the sentence.
 */
export const TOOL_REFUSAL_RESULT_FIELD = "refusal" as const;

/**
 * The same field, on a THROWN refusal.
 *
 * The return path and the throw path had different amounts of vocabulary. A
 * tool that RETURNS a coded refusal is stamped by `markReturnedRefusal`; a tool
 * that THROWS one carried a verdict only when it was a gateway
 * `INVALID_REQUEST`, which `isGatewayInvalidRequestRefusal` reads structurally.
 * Every other deliberate refusal the platform throws reached the boundary as a
 * bare `Error` and was indistinguishable from a bug.
 *
 * The 0.3.212 shakedown of tenant-1a2b3c4e (abnormality 2, and its re-read 2) is
 * that gap seen live: `exec denied: reading another process's environment or
 * memory needs the process inspection grant for this agent; a request has been
 * sent to the operator` is the platform answering correctly and telling the
 * agent what happens next -- and it rendered the full save_memory banner,
 * because `enforceProcessInspectionGrant` throws a plain `Error` and the
 * boundary flattens it to `{status:"error", tool:"exec", error:<sentence>}`
 * with no code anywhere in it. `markReturnedRefusal` is on the RETURN path and
 * never saw it at all.
 *
 * So the throw path gets a mark of its own, read the same way `gatewayCode` is
 * -- structurally, so an error copied or re-thrown across a module boundary
 * still reads as one, and so a producer never has to reach for a class it
 * cannot see. It is deliberately NOT a sentence match: re-deriving the verdict
 * from output shape is how this defect came back three times.
 */
export const TOOL_REFUSAL_ERROR_FIELD = "platformRefusal" as const;

/**
 * The error a deliberate platform refusal is thrown as.
 *
 * Use it wherever the platform is saying no on purpose -- a policy, a missing
 * grant, an operator denial, a shape the mediator cannot make safe -- and the
 * sentence already tells the caller what to do instead. A bug, a timeout or a
 * subsystem that failed is still a plain `Error`, and still a fault.
 */
export class PlatformRefusalError extends Error {
  readonly [TOOL_REFUSAL_ERROR_FIELD] = true;
  readonly code?: string;

  constructor(message: string, options?: ErrorOptions & { code?: string }) {
    super(message, options);
    this.name = "PlatformRefusalError";
    if (options?.code) {
      this.code = options.code;
    }
  }
}

/** Was this thrown as a deliberate refusal? Read structurally; see the field. */
export function isThrownPlatformRefusal(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  return (err as Record<string, unknown>)[TOOL_REFUSAL_ERROR_FIELD] === true;
}

/** Optional machine-readable refusal code carried on a thrown `PlatformRefusalError`. */
export function readThrownPlatformRefusalCode(err: unknown): string | undefined {
  if (!isThrownPlatformRefusal(err)) {
    return undefined;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code.trim() ? code : undefined;
}

/**
 * Coded refusals: the platform answering a question it is entitled to answer
 * no to. Every one of these carries its own remedy in the same result, so a
 * durable memory note about it is noise at best and a contradiction of the
 * product contract at worst.
 *
 * THIS LIST IS THE FALLBACK, NOT THE MECHANISM. A refusal this runtime builds
 * is marked at birth -- thrown as `PlatformRefusalError`, or returned through
 * `registry/tool-result.ts`'s `toolRefusalResult` -- and every downstream
 * reader honours the mark without consulting a vocabulary at all. Making the
 * list the mechanism is what kept this defect alive: five commits taught it one
 * more producer each (`d1bd0f67a`, `39367d8d3` / `db1f144b6`, `c1f3f4de6`,
 * `24ca5c197`) and the mai probe of 0.3.213 found the sixth still waiting
 * (abnormality 1: `protected_path`, from the Workspace structural guard).
 *
 * What the list is still FOR: an envelope this runtime did not build -- a
 * plugin tool's result, the Vault's `reason` beside a generic `error` -- and
 * the producers that pre-date the mark. The guard beside this module derives
 * both halves from the source, so the list cannot fall behind the producers
 * silently; see `tool-refusal.platform-codes.test.ts`.
 *
 * `not_found` is here as the resource probe it is; the `unavailable_for_agent`
 * / `excluded_by_design` / `unknown_*` names are `tools_load`'s verdicts for
 * "your policy does not include this tool" and "that is not a tool", both of
 * which the shakedown watched raise the banner. `invalid_argument` and
 * `missing_argument` are the same tool's answers to a call it cannot read
 * (`toolset` passed for `toolsets`, neither array passed at all) -- argument
 * refusals of the `invalid_request` family, and the guard test beside this
 * module is what found them still classified as faults.
 */
export const PLATFORM_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_argument",
  "missing_argument",
  "owner_only",
  "kind_use_only",
  // The Vault's other read denial (e6a0e770f): a secret the person typed into a secret field (a user_prompt
  // capture) is never readable by the model, by design, as a use-only kind is not.
  "captured_write_only",
  // `oc_vault` refusing to share with a flow's webhook, or to ask for it anything but `use`: the operator's approval of
  // an access_request is the only grant a webhook gets, and the sentence says so.
  "flow_webhook_request_only",
  // `oc_vault` delete (`oc-vault-tool.delete.ts`): an item the agent neither made nor holds delete on, off the
  // operator's own turn; and, on that turn, an item outside the chat's own project. The sentence names the way on.
  "not_yours",
  "other_project",
  "access_denied",
  "not_found",
  "unavailable_for_agent",
  "excluded_by_design",
  // `tools_load` refusing a subagent a tool its spawn policy leaves out: a deliberate no to that caller, remedy in the
  // sentence.
  "subagent_policy_denied",
  // `memory_accounts` (memory-space-providers, section 08): deliberate no's with the remedy in the sentence --
  // a sandboxed agent, a Vault item not typed for the account, an account's control address the operator keeps,
  // moving an account up (a card's), and an argument it cannot use.
  "sandboxed_agent",
  "key_not_for_this_account",
  "control_address_kept",
  "place_up_asks",
  "member_target_invalid",
  "member_level_invalid",
  "memory_space_required",
  // A connect naming a space its provider does not answer to for the account, or a rename naming no memory space
  // here; the sentence names the listing.
  "memory_space_not_found",
  // A rename of a memory kept to be connected again: the sentence names the connect that makes it live.
  "memory_connect_again",
  // A rename or an access edit of one of the instance's own spaces where a name it would write through is a link
  // (`knowledge/memory-space-contract-write.ts`): the sentence names the file and the step that clears it.
  "memory_space_file_unsafe",
  "projects_required",
  "copy_not_found",
  "unknown_tool",
  "unknown_toolset",
  // A team-chat chain (local or across instances) that reached its hop bound:
  // the platform's loop brake, answered the same way by `teammate` and
  // `remote_send`. A new independent turn continues; retrying this one cannot.
  "team_chat_causal_hop_limit",
  // `tools_load` answering the same no-op or refusal for the third time in
  // one run (0.3.245): the load is refused so the loop guards can count it,
  // and the sentence names the remedy ("call it directly").
  "tools_load_noop_repeat",
  // `flow_runs_start` naming a flow that was deleted (`flowdown.deleteFlow`): its builds are retired, kept only as
  // the history of its past runs, and the sentence says it cannot be started.
  "flow_deleted",
  // ── The Workspace authority guards. `structuralPathRefusal` and its siblings
  // in `workspaces/tools/` are the producer the 0.3.213 probe caught rendering
  // the full banner: the platform refusing a write to a protected structural
  // tree, with `save_memory` named in its own remedy sentence. They now mark
  // their results as well; the codes are here so a copy of the same envelope
  // arriving unmarked -- the plugin's module graph reaches these tools through
  // `player-one/plugin-sdk/player-one-workspaces` -- reads the same way.
  "protected_path",
  // A shared instruction file (ALL-AGENTS.md, HARNESS-AGENTS.md, a project's PROJECT-AGENTS.md) where it really is:
  // an agent changes it only through the `instructions` tool, on the operator's yes (instructions/locations.ts).
  "shared_instruction_file",
  // The `instructions` tool: an edit of a file that exists names the revision it read, and a project is the chat's
  // own or one the agent is in.
  "revision_required",
  "not_a_member",
  "flowdown_compile_plan_locked",
  "workspace_delete_confirm_required",
  // Workspace access refusals (`workspaces/access.ts`, returned via `refuse(...)`
  // by `workspaces/tools/files.ts` and `workspaces/tools/workspace-crud.ts`).
  // A mistyped workspace id or scope denial is a deliberate refusal, not a
  // subsystem fault, so it must never trigger the save_memory nudge.
  "imported_agent_no_local_resources",
  "workspace_not_found_or_inaccessible",
  "workspace_owned_by_another_agent",
  "workspace_holds_memory_spaces",
  "workspace_in_another_project",
  "workspace_manage_access_required",
  "memory_read_access_required",
  "memory_write_access_required",
  "invalid_workspace_base_path",
  "cloud_sync_folder_shadowed",
  "workspace_mount_capacity_blocked",
  "workspace_mount_capacity_confirmation_required",
  // The `panels` tool (the tabs beside the chat, private-repo/1p/plans/panels/): each code is the panels service's answer to a
  // call it cannot act on, with the remedy in its own sentence ("Use the uiId ui_show returned here", "at most 24
  // characters", "Close one the person no longer needs"). Passed through as `result.code` from `panels/state.ts`,
  // `panels/sources.ts` and `panels/service.ts`; the tool's own two are the channel and the missing chat.
  "panels_unsupported_channel",
  "no_chat",
  // `panels` action `side`: a word that is neither right nor left. (Setting it from a turn that is not the person's own is
  // `owner_only`.)
  "invalid_side",
  // `operator_answer`, once a share member's words have joined the turn (`agents/share-member-turn.ts`).
  "share_member_in_turn",
  // `questions` answered_here and `job_provide_input`, in a turn a share's wake started, until the operator types in
  // it (`agents/share-member-turn.ts`).
  "share_wake_turn",
  // The `share` tool (private-repo/1p/plans/shared-documents/ D28): the share, member or
  // document it was given is not one this chat holds, the link is not a share
  // link, the card was not raised (the asker's chat, the pending limit), the
  // causal chain is spent, or the sharing service refused with its own code
  // carried beside `share_refused`. Every one names the next step.
  "share_unsupported_channel",
  "share_no_agent",
  "share_not_found",
  "share_member_unknown",
  "share_document_unknown",
  "share_invalid_link",
  "share_hop_limit",
  "share_ask_refused",
  "share_refused",
  "invalid_source",
  "invalid_url",
  "invalid_view",
  "view_too_large",
  "title_required",
  "title_too_long",
  "too_many_tabs",
  "unknown_tab",
  "unknown_card",
  "workspace_access_refused",
  // The rest of what those same tools answer no to, read message by message:
  // an argument the tool cannot act on, or a resource it looked for and did not
  // find. Each names the remedy in its own sentence ("Use workspace_write_file
  // to create a new file", "pass replace_all:true", "Use workspace_cloud_status
  // to list mounts"), which is the definition at the top of this file.
  "missing_path",
  "missing_content",
  "missing_old_string",
  "missing_new_string",
  "missing_workspace_id",
  "invalid_path",
  "invalid_params",
  "empty_old_string",
  "noop",
  "not_unique",
  "file_not_found",
  "file_too_large_to_edit",
  // An edit of a file that is not UTF-8 (`infra/utf8-text-edit.ts`): the sentence says to convert it or use a command.
  "file_not_utf8",
  "not_a_file",
  "mount_not_found",
  "unsupported_provider",
  // `workspace_cloud_connect`: cloud drives connect to a project, and this chat is in none.
  "project_required",
  // `routing` (`simulate` and `assign_pool`): a project name matched more than one project;
  // the sentence tells the caller to pass the project id instead.
  "ambiguous_project",
  // `oc_vault_manage`: the item is referenced, so it is not deletable. A
  // deliberate no with the reference list in the same result.
  "item_in_use",
  // `pools.delete` and pool-delete tools: the account pool is still used by a
  // project, agent, non-ended session, API key, or exclusive account; the
  // refusal lists what still uses it and tells the caller to move them first.
  "pool_in_use",
  // `models`: the tool reaches every active agent since 2026-09-09 so that any
  // of them can pick its own model, but three of its actions (ignore /
  // unignore / set_effort_default) change the whole instance and stay the main
  // agent's. The refusal names who to ask, which is the definition at the top
  // of this file; it is marked at birth by `toolRefusalResult` as well, and is
  // here so a copy of the same envelope arriving unmarked reads alike.
  "main_agent_only",
  // `models` list, pick and set: a filter that does not fit the kind
  // (`invalid_filter`), a pick with no need (`need_required`), a recommend with
  // no work (`work_required`), and a set from
  // an agent that is not main without the reason the approval card shows
  // (`reason_required`) are bad input, each answered with the remedy.
  // `set_refused` is a model default that cannot be made or asked for (a
  // provider this installation cannot use for the job, a model it does not
  // offer, a chat that may not ask the operator), with the reason in the same
  // result. A lookup that fails underneath throws and is `models_failed`.
  "invalid_filter",
  "need_required",
  "work_required",
  "reason_required",
  "set_refused",
  // `models` ask_pin that cannot be asked (a chat that may not ask the operator),
  // and `routing` writing a route whose first model the operator keeps out of
  // automatic use (`model_not_routable`): the sentence names `ask_pin`, the way
  // to the operator's yes, and nothing was changed.
  "ask_pin_refused",
  "model_not_routable",
  // An agent's choice of a model outside routing while the operator's switch
  // "Agents can ask to use models outside routing" is off
  // (`outside_routing_off`: the sentence says the operator picks it in the
  // model picker), and `models` allow when this chat may not ask the operator
  // (`ask_refused`). Nothing was changed.
  "outside_routing_off",
  "ask_refused",
  // An app's approval card (`apps` showing an app across every project): the operator said no
  // (`approval_denied`), did not answer in time (`approval_expired`), or another card from this chat is still
  // open (`approval_busy`). Each says nothing was changed; it is the operator's answer, not a fault.
  "approval_denied",
  "approval_expired",
  "approval_busy",
  // `models` allow or block on a model the operator turned off for the kind
  // (`turned_off`, `disabled_model_for_kind`, `disabled_provider`, `disabled_capability_for_pool`):
  // it serves nothing there, named or not, and the sentence says only the
  // operator turns it back on. Nothing was changed.
  "turned_off",
  "disabled_model_for_kind",
  "disabled_provider",
  "disabled_capability_for_pool",
  // `task_spawn_worker` with `auto`: no decision model can answer, so Auto
  // cannot choose the worker's model; the sentence says to spawn without it.
  "auto_unavailable",
  // `contacts_manage`: the operator's own card cannot be deleted or taken out
  // of the main list; the sentence says to edit its name, description or
  // picture instead.
  "operator_card_protected",
  // `contacts_manage` on the operator's own verified channel row: a sandboxed agent may not change it
  // (`operator_row_protected`), and another card from this chat is already waiting (`operator_busy`). Each says
  // nothing was changed.
  "operator_row_protected",
  "operator_busy",
  // `contacts_manage`: an agent's own card (its name) stays while the agent
  // does, and its `agent` link row is the runtime's to write; the sentence
  // says to edit the card's name instead.
  "agent_card_protected",
  // `contacts_manage` merge (`ContactMergeRefusal`): each sentence says what
  // to do instead (pick another contact, trim the notes, drop the address).
  "same_contact",
  "already_merged",
  "address_in_use",
  "notes_too_long",
  // `operator_notes` replace_section (`replaceNoteSection`): the replacement
  // would cut the notes by more than half. The sentence says to replace a
  // narrower section or ask the operator to rewrite the notes on their card.
  "removes_too_much",
  // The operator card's time zone (`infra/iana-time-zone.ts`), on every write
  // path: `operator_notes`, `contacts.update`, the browser hint. The sentence
  // names the expected form and the nearest valid zones, so the caller corrects
  // and retries. `notes_too_long` and `revision_conflict` (listed with their
  // first producers) are the card's notes' other two.
  "invalid_timezone",
  // The operator card's language (`infra/speech-language.ts`), on every write
  // path: `operator_notes`, `contacts.update`. The sentence names the expected
  // form and the nearest valid codes.
  "invalid_language",
  // How the operator's chats draw messages between agents
  // (`infra/team-chat-display.ts`), on every write path: `team_chat_display`,
  // `contacts.update`. The sentence names the three modes.
  "invalid_display_mode",
  // An agent's emoji (`flowdown/runtime/agent-card-emoji.ts`), on every write
  // path: `contacts_manage`, `contacts.update`, `site_admin`, `agent_create`,
  // `onboarding_complete`. The sentence says what one emoji is.
  "invalid_emoji",
  // A picture `site_admin` names for an agent (`agents/agent-picture-param.ts`):
  // not a data:image URL or a file inside its workspace, or not a picture. The
  // sentence says which.
  "invalid_avatar",
  // ── Absorbed from `memory/turn-failures.ts`, which kept a SECOND list of the
  // same fact (`EXPLORATORY_ERROR_CODES`) and a sentence regex beside it. Two
  // owners for one distinction is the habitat this defect kept coming back in:
  // a producer taught to one list stayed unknown to the other. One owner now,
  // and the nudge reads it.
  "invalid_status",
  "blocked",
  "local_media_path_not_allowed",
  "workspace_media_reference_invalid",
  "workspace_media_access_denied",
  "invalid_workspace_path",
  // ── Census pass: the undecided producers, ruled.
  //
  // The 2026-09-10 census pass over the forty-five producers that were
  // carried as undecided debt. Each code below was read at its call site and
  // is a deliberate no with its remedy in the same result: a name that is
  // taken, a state that is wrong for the call, a surface that belongs to the
  // operator, an argument that cannot be read, a thing that is not there. An
  // agent meeting one of these has not failed at anything.
  // Memory Spaces, skills, Fold sources and the search tools.
  "audience_mismatch",
  "bad_lines",
  "bad_params",
  "bad_path",
  "bad_source",
  "caller_identity_required",
  "canonical_owner_required",
  "confirmation_required",
  "conflicting_params",
  "conflicting_targets",
  "connection_scope_required",
  "contract_files_missing",
  "existing_access_invalid",
  "existing_audience_immutable",
  "existing_inbox_missing",
  "existing_inbox_unsafe",
  "existing_root_missing",
  "existing_settings_identity_mismatch",
  "existing_settings_invalid",
  "exists_elsewhere",
  "fold_not_configured",
  "fold_project_decision_required",
  "fold_project_id_missing",
  "force_reindex_not_effective",
  "force_reindex_unverified",
  "global_write_confirmation_required",
  "invalid_access",
  "invalid_action",
  "invalid_kind",
  "invalid_lesson",
  "invalid_max_resume_attempts",
  "invalid_notes",
  "invalid_query",
  "invalid_regex",
  "invalid_scope",
  "invalid_seed_file",
  "invalid_slug",
  "invalid_system_root",
  "invalid_workspace",
  "link_policy_required",
  "memory_inbox_missing",
  "memory_space_slug_reserved",
  "memory_workspace_not_registered",
  "memory_workspace_path_mismatch",
  "memory_workspace_path_unsafe",
  "missing_files",
  "missing_keywords",
  "missing_query",
  "missing_summary",
  "missing_title",
  "missing_workspace",
  "named_access_creation_disabled",
  "named_access_not_allowed",
  "no_sources",
  "no_workspace",
  "no_writable_systems",
  "not_granted",
  "nothing_to_save",
  "owner_access_creation_disabled",
  "passthrough_agent_not_manageable",
  "path_escapes_workspace",
  "primary_access_invalid",
  "primary_owner_immutable",
  "primary_owner_required",
  "primary_root_foreign_settings",
  "primary_root_registered_elsewhere",
  "primary_scope_not_allowed",
  "primary_settings_invalid",
  "primary_workspace_not_allowed",
  "primary_workspace_unresolved",
  "project_skill_required",
  "project_skill_scope_required",
  // A search query past its tool's length cap: `sandbox_search` (256
  // characters) and the Fold sources search (200). The message names the cap.
  "query_too_long",
  "root_missing",
  "sandbox_forbidden",
  "search_unavailable",
  "shared_owner_not_allowed",
  "skill_not_found",
  "skill_notes_limit_exceeded",
  "system_not_found",
  "too_many_seed_files",
  "write_access_denied",
  // Jobs, tasks, flows and contacts.
  // job_create, whose envelopes were unreadable until the same census pass
  // gave them a `status`, so nothing had ever seen these. Each names a
  // condition the caller can act on: a config ceiling too low for delegation,
  // a name already taken, a rule about projects, an access grant the job agent
  // must be given first, a reference that will not resolve.
  "coordinator_spawn_depth_unavailable",
  "description_required",
  // The jobs store refusing to write a job that was deleted: a save from a
  // snapshot older than the delete would re-create the row. Deliberate, and the
  // sentence says what to do instead (drop the snapshot).
  "job_deleted",
  "job_exists",
  "job_requires_single_project",
  "job_workspace_agent_manage_access_required",
  "project_not_found",
  "workspace_not_registered",
  "workspace_ref_invalid",
  // `unauthorized` is the flow response tool's uniform rejection: a missing key
  // and a wrong key fail identically, so the tool never reveals which runs
  // carry one. The census could not see it until the single-word pattern
  // landed beside this pass.
  "unauthorized",
  "address_in_use",
  "artifact_unavailable",
  // operator_ask / operator_notify / questions: urgency outside urgent/normal/low and legacy aliases (N-08).
  "bad_urgency",
  // questions withdraw: reason outside answered_in_chat / out_of_date (N-08).
  "bad_withdraw_reason",
  "flowdown_build_caller_inactive",
  "flowdown_build_caller_invalid",
  "flowdown_build_scope_mismatch",
  "flowdown_build_source_mismatch",
  "flowdown_build_stage_stale",
  "flowdown_build_stage_unreserved",
  "flowdown_compile_context_invalid",
  "flowdown_compile_context_stale",
  "flowdown_compile_dependency_required",
  "flowdown_coordinator_required",
  "flowdown_dispatch_permit_stale",
  "flowdown_emergent_evidence_invalid",
  "flowdown_emergent_evidence_required",
  "flowdown_planner_incomplete",
  "flowdown_planner_not_allowed",
  "flowdown_planner_required",
  "flowdown_preflight_required",
  "flowdown_preflight_stale",
  "flowdown_readiness_stale",
  "flowdown_revision_planner_not_allowed",
  "flowdown_revision_requires_resume",
  "flowdown_seal_drifted",
  "flowdown_worker_agent_invalid",
  "flowdown_worker_task_type_invalid",
  "flowdown_workflow_refresh_invalid",
  "invalid_address",
  "invalid_effort",
  "invalid_input",
  "invalid_param",
  "missing_field",
  "missing_param",
  "missing_questions",
  "no_artifact",
  "no_open_ask",
  "not_authorised",
  "not_direct_callable",
  "not_pending",
  // `hosting` on an app an operator extension owns (`host-site.ts`, `ensureOperatorHostApp`): that extension's alone.
  "operator_owned",
  "placeholder_id",
  "plan_required",
  "provider_capacity",
  // operator_ask: a recommended answer over its length cap (A-1126-29); the agent shortens it and asks again.
  "recommendation_too_long",
  "rejected_placeholder_artifact",
  "resource_pressure",
  // Contact card channels: self-registered channels (`in-app`, `push`) are managed by the device/browser and cannot be added, edited, or deleted manually.
  "self_registered_channel_managed_by_device",
  "unknown_code",
  // operator_ask / operator_notify / questions / flow Urgent sends: required one-line reason at Urgent (D7, N-08).
  "urgent_reason_required",
  "urgent_reason_too_long",
  "use_flow_step",
  "worker_retired",
  "workspace_access_denied",
  "workspace_not_found",
  "wrong_id_kind",
  // Sessions, tools, models, providers and the operator surfaces.
  "agent_not_found",
  "agent_sessions_store_empty",
  "all_templates_unknown",
  "ambiguous_model",
  "archive_not_found",
  "catalogue_required",
  "change_required",
  "conflicting_arguments",
  "derived_already_exists",
  "empty_filter",
  "generated_config_metadata",
  "header_mismatch",
  "invalid_credential_ref",
  "invalid_region",
  "invalid_thinking_level",
  "invalid_time_range",
  "invalid_todos",
  // A provider whose accounts only its own service makes (Player One Trial): nothing to connect by hand.
  "managed_provider",
  "missing_command",
  "missing_items",
  "missing_provider_id",
  "missing_step_name",
  "missing_target",
  "missing_template_id",
  "missing_url",
  "model_required",
  "no_op_update",
  "oauth_required",
  "pack_not_found",
  "permission_authority",
  "protected_system_agent",
  "raw_credential_rejected",
  "revision_conflict",
  "session_not_found",
  "sessions_store_empty",
  "switch_refused",
  "thinking_level_required",
  "too_many_actions",
  "too_many_models",
  "too_many_ops",
  "tool_policy_authority",
  "trash_restore_required",
  "unknown_command",
  // A coding harness Arc's client cannot run: its backend is not registered, or it has no sign-in Arc can use yet.
  "backend_missing",
  "harness_not_runnable",
  // An account a harness cannot run on (GitHub Copilot CLI and Gemini CLI have no sign-in of their own in Arc).
  "harness_account_unsupported",
  "unknown_harness",
  "unknown_model",
  "unknown_provider",
  "unknown_template",
  "unknown_todo_ids",
  // `todo` with `list`: no list of that name in this conversation (a view, or an edit whose expectedRevision says it was
  // read), and a new name past the most lists a conversation may keep. Each sentence says what to do instead, and the
  // lists there are come back with it.
  "todo_list_not_found",
  "too_many_todo_lists",
  "unsupported_thinking_level",
  "unusable_sandbox",
  "use_update_agent",
  // `providers` set_order: it writes nothing and answers with the `routing` update_pool call to make.
  "use_update_pool",
  "would_drop_keys",
  // `site_admin` update_config (acf56a2ad5): signed-request destinations, and
  // the MCP servers bound to them, are the operator's to change; the sentence
  // says where (Admin, or the config file). Also `lock`'s break, which only a
  // turn with the operator's authority may make.
  "operator_only",
  // `lock`: the session already holds or waits for the resource as the other
  // kind (exclusive or shared); the sentence says to release it first.
  "kind_mismatch",
  // `lock` release with `claim_id`: caller is not above the holder, or the
  // holder is not stopped with no run going; each sentence says what to do.
  "lock_not_above_holder",
  "lock_holder_active",
  // `machines` add: a machine of that name is already in the list; the sentence says to update it.
  "machine_exists",
  // `machines` add: the list holds the most servers it takes; the sentence says to remove one.
  "machines_full",
  // A bound on how often something may be done has been reached; the sentence says when to try again.
  "rate_limited",
  // A Vault value or key file asked for outside a harness session (the Vault's own reason); the sentence says so.
  "harness_required",
  // `machines` on a paired computer (machines-sidekick): no paired computer answers to the name an add gave, or the
  // turn may not reach the operator's computers (the operator-device rule, its own sentence).
  "computer_not_found",
  "operator_devices_only",
  // ── Census pass, 2026-09-15: the codes the scan itself could not see.
  //
  // The 2026-09-10 pass ruled every code the census showed it and emptied the
  // undecided list, so the debt read as paid. It was not: the SCAN had three
  // blind spots, and ten codes sat behind them, unruled and therefore faults by
  // default. None was a judgement anyone had made; each was a producer the
  // census walked straight past, which is the sixth time this defect has taken
  // that exact shape. The scan is widened beside this pass
  // (`tool-refusal.producers.ts`) so the blindness cannot come back silently;
  // these are its findings, read at their call sites like the rest.
  //
  // The jailed agent's own search tool. `readFileWindow` returns
  // `{error, message}` as a descriptor and the tool forwards it through `err`,
  // so no literal ever reached a builder and nothing classified them. Both are
  // argument refusals of the `invalid_request` family, and both name the shape
  // they wanted in the same sentence.
  "bad_offset",
  "bad_length",
  // Fold relocation, where the code is assembled into a `const` from a ternary
  // over the thrown reason and only then forwarded -- invisible to a scan that
  // read call sites. `fold_not_bound` is the sibling of `fold_not_configured`
  // above: a binding the operator has not made, named so the skill can branch.
  // `new_root_missing` carries its remedy in the message it is thrown with
  // ("move the files before relocating").
  "fold_not_bound",
  "new_root_missing",
  // `fold_relocate` refusing a project something else here holds, or one this
  // instance did not make for the Space (the rule the attach's heal follows);
  // each sentence names the step that gives the Space an index of its own.
  "fold_relocate_claimed",
  "fold_relocate_not_made_here",
  // The Flowdown dispatch gates, written as `cond ? "a" : "b"` in the code slot.
  // Each states that no task was claimed and no worker was started, and names
  // the build chat as the way on; `already_dispatched` names the resume door for
  // the worker that exists. A second planner is refused on purpose.
  "flowdown_dispatch_permit_required",
  "flowdown_planner_already_dispatched",
  "flowdown_compiler_already_dispatched",
  // `providers`, same ternary shape. `auth_required` is the endpoint answering
  // 401/403 to a credential the operator captured -- the remedy is in Vault, and
  // the sentence says so. `no_models` is the reading this pass is least certain
  // of: an endpoint that answered with an empty catalogue is a probe returning
  // nothing, like `not_found` above, and it names the base URL as the thing to
  // check -- but a discovery error lands here too, carrying its own message. It
  // is ruled a refusal because the dominant case is a correct empty answer, and
  // because telling an agent its turn FAILED is the worse error of the two.
  "auth_required",
  "no_models",
  // ── Path and name guards, 2026-09-30: a path where a single name belongs, or
  // a file or folder the agent file policy keeps out of reach. Each sentence
  // names what it wanted or what still works: a plain file or skill name, a
  // real session id, a readable source file, a delete without trash.
  "bad_filename",
  "invalid_skill_name",
  "invalid_session_id",
  "invalid_source_path",
  "trash_refused",
  // agent_create and site_admin's update_agent, refusing a skill name that
  // resolves to nothing (#899). An argument refusal: nothing was written, and
  // the message names each missing name and where to find the real one.
  "unresolved_skills",
  // ── Teams, 2026-11-11 (private-repo/1p/plans/teams/PLAN.md). The teams
  // store answers every refusal as a value whose sentence names the fix
  // (`TeamRefusalCode`, `teams/types.ts`), and `team_list` and `team_admin`
  // pass it on unchanged; `tools/teams/refusals.test.ts` holds this list to
  // that union. `project_not_found` is listed above. The last two are the
  // tools' own: who may change a team (the sentence says who can), and a
  // second team of one name in a project (it gives the first one's id).
  "team_not_found",
  "team_text_invalid",
  "team_too_many_members",
  "team_member_duplicate",
  "team_member_not_found",
  "team_agent_not_registered",
  "team_agent_not_eligible",
  "team_not_in_project",
  "team_change_not_allowed",
  "team_name_taken",
  // ── Arc apps, 2026-11-20 (the `apps` tool, `apps-tool.ts`). Each is a no
  // whose sentence names the fix: a ref the tool cannot read, a place word that
  // is not a place, a project with no default workspace to keep apps in, a
  // caller without manage on that workspace, and a coding agent asking for
  // more than list, get, add and copy.
  "invalid_app",
  "invalid_place",
  "no_project_workspace",
  "not_allowed",
  "coding_profile",
  // ── Shared confirm-token flow (`agents/confirm/facts-confirm.ts`) and
  // `notification_modes` (`agents/tools/operator/notification-modes.ts`, N-09):
  // deliberate refusals naming the confirm token or the invalid mode/input.
  "confirm_required",
  "confirm_reason_required",
  "contact_not_found",
  "mode_not_found",
  "mode_name_required",
  "mode_name_too_long",
  "mode_name_exists",
  "mode_instructions_too_long",
  "invalid_mode_channel_ref",
  "invalid_mode_strategy",
  "invalid_mode_routing",
  "mode_is_active",
  "invalid_ends_at",
  "invalid_mode_switch",
  "invalid_mode_actor",
  // `providers` action=use_plan: a sandboxed session cannot restore a Player One AI plan.
  "sandboxed",
  // `routing` pool lifecycle actions: deliberate refusals protecting accounts from silent disconnect,
  // and preventing silent fallback to Default Pool (`pool_in_use` is listed above).
  "pool_remove_last_pool",
  "pool_unassign_fallback_default",
  // `assign_pool` with no pool: the pool the agent's work would pay from next no longer exists.
  "pool_unassign_next_missing",
  // `hosting` (`host-site.ts`): caller-side argument, path, mount-kind, and action refusals.
  "missing_params",
  "bad_dir_path",
  "not_a_directory",
  "dir_not_found",
  "not_app",
  "unknown_action",
  // `assign_pool` on a project: the pool the project's chats would pay from after the change does not exist on this Arc.
  "project_pool_missing",
]);

/**
 * The other half of the vocabulary: coded answers that ARE faults.
 *
 * A code that is in neither set is unclassified, and unclassified is how this
 * defect kept coming back -- five times, each time by teaching the detector one
 * more output shape or one more producer after a live probe found it. The guard
 * test beside this module walks `runtime/src` itself, enumerates the coded
 * refusal producers it finds, and fails when a code one of them emits belongs to
 * neither set, so a newly added code in the guarded producers has to be called a
 * refusal or a fault before it ships rather than silently becoming a fault by
 * default. The producers it enumerates are named there, and it fails when the
 * enumeration finds fewer than it did.
 */
export const PLATFORM_FAULT_CODES: ReadonlySet<string> = new Set([
  "no_session",
  // `contacts_manage`: the operator's card for a verified channel row could not be raised (the call had no chat,
  // `no_session` above, or the waiting card could not be saved). Something went wrong; it is not an answer.
  "operator_unavailable",
  // `memory_accounts`: a runtime method failed with no code of its own.
  "memory_accounts_failed",
  // `harness_pools`: a harness list method failed with no code of its own.
  "harness_pools_failed",
  // `harness_pools` action=list: the harness's stored settings are damaged or can't be read now. Nothing the agent
  // passed was wrong; the sentence says what ends it.
  "harness_settings_unreadable",
  // `harness_pools` action=list: the harness's bound account pool can't be read right now. Nothing the agent passed
  // was wrong; the sentence says what ends it.
  "harness_pool_unreadable",
  // `trash`: a Trash read or restore failed with no code of its own.
  "trash_failed",
  // `instructions`: a read or an ask failed with no code of its own.
  "instructions_failed",
  // `notification_modes`: an unexpected failure with no coded ContactModeError.
  "notification_modes_failed",
  // The installation does not know its own public address, so nothing elsewhere has an address to call.
  "no_public_address",
  // `run_notice` could not write a minted URL to its private file, so it revoked the URL and made no notice.
  "url_file_failed",
  "no_agent",
  "load_failed",
  "vault_unavailable",
  // `oc_vault_manage`: the check itself failed, which is a fault, unlike
  // `item_in_use` beside it -- a deliberate no with the remedy in the sentence.
  "reference_check_failed",
  // `routing` pool changes: what the change depends on (a pool's users, its accounts, an agent's projects) couldn't
  // be read, so nothing was changed.
  "pool_check_failed",
  // `workspace_cloud_connect`: the connection service or the sync engine is not
  // there to ask, or the provider could not be reached. Nothing the agent
  // passed was wrong.
  "connection_unavailable",
  "sync_unavailable",
  "temporarily_unavailable",
  // `journal`: journal.db could not be opened (journal/database.ts). Nothing the
  // agent passed was wrong; the store failed on the tool's behalf.
  "journal_unavailable",
  // The Workspace file and cloud tools. Every one of these is a subsystem that
  // failed on the tool's behalf (a read, a write, a sync, a mount), which is
  // exactly the shape the save_memory nudge exists for.
  "read_failed",
  "workspace_read_file_failed",
  "workspace_write_file_failed",
  "workspace_edit_file_failed",
  "workspace_delete_file_failed",
  "workspace_move_file_failed",
  "workspace_list_files_failed",
  "workspace_search_failed",
  "workspace_get_failed",
  "workspace_list_failed",
  "workspace_update_failed",
  "workspace_delete_failed",
  "workspace_cloud_attach_failed",
  "workspace_cloud_browse_failed",
  "workspace_cloud_connect_failed",
  "workspace_cloud_detach_failed",
  "workspace_cloud_history_failed",
  "workspace_cloud_mkdir_failed",
  "workspace_cloud_status_failed",
  "workspace_cloud_sync_failed",
  // ── Census pass: the undecided producers, ruled.
  //
  // The other half of the same census pass. Each of these is a subsystem
  // that failed on the tool's behalf -- a read, a write, a spawn, an index,
  // a compile -- so a durable note may genuinely help.
  // Memory Spaces, skills, Fold sources and the search tools.
  "attach_failed",
  "context_connections_failed",
  "coordinator_unreachable",
  "create_failed",
  "delete_failed",
  "fold_sources_failed",
  "fold_unavailable",
  "get_failed",
  "get_file_failed",
  "list_failed",
  "project_skill_resolution_failed",
  "refresh_failed",
  "register_failed",
  "rescan_failed",
  "save_failed",
  "search_failed",
  "search_index_status_failed",
  "search_query_failed",
  "search_reindex_failed",
  "set_failed",
  "sleep_failed",
  "trash_failed",
  "update_failed",
  // Jobs, tasks, flows and contacts.
  // job_create, newly visible with its envelopes. Each of these is a runtime
  // or a store that failed underneath: the coordinator would not start, a
  // project workspace would not resolve, a flowdown job would not persist.
  "coordinator_start_unavailable",
  "project_default_workspace_unavailable",
  "flowdown_job_persistence_failed",
  "clear_failed",
  "conductor_start_failed",
  "coordinator_start_failed",
  "db_error",
  "events_failed",
  "flow_build_failed",
  "flow_instantiate_failed",
  "flow_patch_failed",
  "no_driver_session",
  "not_available",
  "spawn_failed",
  "start_failed",
  "tree_failed",
  // Sessions, tools, models, providers and the operator surfaces.
  "adopt_failed",
  "archive_probe_failed",
  "archive_unreadable",
  "chat_catalogue_error",
  "chat_catalogue_query_failed",
  "chat_info_failed",
  "config_not_found",
  "derived_probe_failed",
  "env_info_failed",
  "flush_failed",
  "gateway_error",
  "load_sessions_failed",
  "logs_unavailable",
  "manage_failed",
  "models_failed",
  // `models` action=recommend: neither a decision model nor the chat fallback answered.
  "recommend_failed",
  "mutate_failed",
  "no_agent_id",
  "no_session_key",
  "oauth_projection_failed",
  "providers_failed",
  "providers_info_failed",
  "rename_failed",
  // `routing` action=eligible_harnesses: the gateway check itself failed with no refusal code.
  "eligible_harnesses_failed",
  "routing_failed",
  "session_id_repair_failed",
  "session_store_unreadable",
  "sessions_dir_unreadable",
  "todo_failed",
  "transcript_probe_failed",
  "transcript_read_failed",
  "usage_lookup_failed",
  "whoami_failed",
  "write_failed",
  // ── Census pass, 2026-09-15: see the note in the refusal set above.
  //
  // The one fault among the ten the widened scan found. It is the last branch of
  // the relocate mapping -- every reason the tool recognises has its own code
  // above it, so this one is reached only when Fold or the registry threw
  // something nobody has mapped. That is a subsystem failing on the tool's
  // behalf, and a durable note about it may genuinely help.
  "relocate_failed",
  // `apps`, 2026-11-20 (`apps-tool.ts`): an action threw (a folder that could not
  // be read or was removed mid-copy, a walk refused). Caught at the tool so the
  // raw error, which can name host paths, never reaches the agent.
  "apps_failed",
  // `hosting` (`host-site.ts`): managed app stop failed or an unexpected runtime error was caught.
  "stop_failed",
  "error",
]);

/** Normalised the same way as `isPlatformRefusalCode`; see the note there. */
export function isPlatformFaultCode(code: unknown): boolean {
  return typeof code === "string" && PLATFORM_FAULT_CODES.has(normalizeRefusalCode(code));
}

/** Codes arrive spelled both ways (`not-found`, `NOT_FOUND`); read one shape. */
export function isPlatformRefusalCode(code: unknown): boolean {
  if (typeof code !== "string") {
    return false;
  }
  const normalized = normalizeRefusalCode(code);
  return normalized.length > 0 && PLATFORM_REFUSAL_CODES.has(normalized);
}

function normalizeRefusalCode(code: string): string {
  return code.trim().toLowerCase().replace(/-/g, "_");
}

/**
 * The coded refusal a RETURNED result carries, if it is one.
 *
 * The throw path already has its verdict: `isGatewayInvalidRequestRefusal` reads
 * the thrown error and the boundary stamps `refusal: true` on the envelope it
 * builds. A tool that RETURNS `{status:"error", error:"owner_only", ...}` never
 * throws, so nothing stamped it, and the int-7 probe of mai watched the
 * save_memory nudge fire on all three of `tools_load`'s `owner_only` refusals
 * (`.local/next-stage/mai-probe-int7.md`, abnormality 2) -- the platform
 * answering correctly, and the agent told to distil the answer into a durable
 * memory note each time.
 *
 * So the return path gets the same reading, from the same vocabulary.
 *
 * TWO envelope shapes say "this failed", because two families of tools write
 * them: `{status:"error", ...}` (the shape `tools_load` and the tool boundary
 * produce) and `{ok:false, ...}` (the shape `oc-vault-tool.results.ts` produces
 * by hand). Only the first was read until int-8, so the Vault's live refusal --
 * `{"ok":false,"error":"access_denied","reason":"kind_use_only"}`, no `status`
 * key at all -- classified as a fault and raised the save_memory nudge
 * (`.local/next-stage/mai-probe-int8.md`, FAIL 3).
 *
 * Within either shape the code sits in `error`, in `code`, or nested under
 * `error.code`, and the Vault puts the specific verdict in `reason` beside the
 * generic code in `error`, so `reason` is read as a fallback. Anything that is
 * neither shape, and any code outside `PLATFORM_REFUSAL_CODES`, is not a
 * refusal and this returns nothing rather than guessing.
 */
export function readPlatformRefusalCode(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const statusSaysError = typeof record.status === "string" && record.status.trim().toLowerCase() === "error";
  const okSaysError = record.ok === false;
  if (!statusSaysError && !okSaysError) {
    return undefined;
  }
  const nested = record.error;
  const code =
    typeof record.code === "string"
      ? record.code
      : nested && typeof nested === "object" && typeof (nested as { code?: unknown }).code === "string"
        ? (nested as { code: string }).code
        : typeof nested === "string"
          ? nested
          : undefined;
  if (code !== undefined && isPlatformRefusalCode(code)) {
    return code;
  }
  return isPlatformRefusalCode(record.reason) ? (record.reason as string) : undefined;
}

/**
 * A refusal envelope is not always beside its text. Some tools build their
 * result by hand -- `content: [{type:"text", text: JSON.stringify(payload)}]`
 * and no `details` at all (`oc-vault-tool.results.ts` is the shape the probe
 * read on the Vault's `kind_use_only` refusal) -- so the only copy of the code
 * that reaches a reader downstream is the serialised JSON in the text block.
 *
 * Read that too, off the same vocabulary, so the classification does not depend
 * on which result helper a tool author happened to use. Bounded and
 * non-throwing: only a block that is itself a JSON object is parsed, and only
 * up to a size no refusal envelope comes near.
 */
const MAX_REFUSAL_TEXT_CHARS = 16_384;

export function readPlatformRefusalCodeFromText(text: unknown): string | undefined {
  if (typeof text !== "string") {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}") || trimmed.length > MAX_REFUSAL_TEXT_CHARS) {
    return undefined;
  }
  try {
    return readPlatformRefusalCode(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

/** Did the tool-execution boundary already classify this envelope as a refusal? */
export function isMarkedToolRefusal(envelope: unknown): boolean {
  if (!envelope || typeof envelope !== "object") {
    return false;
  }
  return (envelope as Record<string, unknown>)[TOOL_REFUSAL_RESULT_FIELD] === true;
}

/** The text of every text-shaped block in a result's `content`, in order. */
function toolResultTextBlocks(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  return content.flatMap((block) =>
    block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
      ? [(block as { text: string }).text]
      : [],
  );
}

/**
 * The coded refusal a whole tool RESULT carries, wherever the tool put it.
 *
 * This is the reader the tool-execution boundary stamps from, and it is
 * deliberately the LAST place that has to know about envelope shapes: a tool
 * result reaches it before anything downstream has flattened, sanitised or
 * re-wrapped it, so a reader here sees what the tool actually wrote.
 *
 * Three places, because tools write their results three ways and the previous
 * two attempts each knew about one of them:
 *
 *   `details`      what `jsonResult` / `payloadTextResult` attach, so every
 *                  tool that returns a plain object (`tools_load`) lands here.
 *   the result     a tool that hands back the payload itself.
 *   a text block   `oc-vault-tool.results.ts` builds `content: [{type:"text",
 *                  text: JSON.stringify(payload)}]` and `isError: true` BY
 *                  HAND, with no `details` at all. `markReturnedRefusal` read
 *                  only `details`, so the Vault's `kind_use_only` was never
 *                  stamped and the save_memory nudge went on rendering on it
 *                  (`.local/next-stage/mai-probe-int8.md` FAIL 3, and again in
 *                  the 0.3.210 shakedown's re-read 3).
 *
 * A block is read per block, not joined: `tools_load` appends a "could not
 * attach" note as a second block, and the join is no longer a JSON document.
 */
export function readToolResultRefusalCode(result: unknown): string | undefined {
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const record = result as Record<string, unknown>;
  const fromDetails = readPlatformRefusalCode(record.details);
  if (fromDetails !== undefined) {
    return fromDetails;
  }
  const fromResult = readPlatformRefusalCode(record);
  if (fromResult !== undefined) {
    return fromResult;
  }
  for (const text of toolResultTextBlocks(record.content)) {
    const fromText = readPlatformRefusalCodeFromText(text);
    if (fromText !== undefined) {
      return fromText;
    }
  }
  return undefined;
}
