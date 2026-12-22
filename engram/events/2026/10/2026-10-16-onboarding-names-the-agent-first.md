> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Onboarding names the agent first; default names Player One and Ready (2026-10-16)

Operator request of 2026-10-16, on top of e9d2c70cc (the kickoff card reads "Welcome Player One!"). Three rulings:

- **The opening line.** Right after the kickoff card, the main agent's first onboarding message is "Hey, I've got no name right now. What would you like to call me?" (the operator wrote "Hey I've got no name right now, what would you like to call me"; punctuation as given by the coordinator).
- **The operator is "Player One"** wherever the product names them and no name is set yet.
- **The main agent is "Ready"** until the operator names it: in the UI (chat header, sidebar, agent lists) and in its own identity.

## What was built

- `runtime/src/canon/default-names.ts` owns both defaults (`DEFAULT_OPERATOR_NAME` = `PRODUCT_NAME`, `DEFAULT_MAIN_AGENT_NAME` = "Ready", `defaultAgentName(agentId)` for main only). `default-names.test.ts` pins the copies that cannot import it: `ops/deploy/1p.json`, the main built-in profile and `ops/deploy/templates/BOOTSTRAP.md`.
- **Opening line: prompt-driven, not posted by the runtime.** `ONBOARDING_OPENING_LINE` lives in `runtime/src/platform/onboarding-kickoff.ts` and is carried in the kickoff entry's text ("If you have not said anything in this chat yet, your first message is its opening line"), and BOOTSTRAP.md Stage 1 makes it the whole first message. Why not a deterministic `chat.inject`: the playbook's silent preflight (`skills_load` web-ui-pages, `tools_load` with its auto-yield, `operator_notes` read) runs before the first message, and the line must render in the browser's language when that is not English (the "never gate on English" rule). Posting English text from the runtime would break both. `platform-tests/unit/onboarding-kickoff.test.ts` pins the line, its order in Stage 1 and its presence in the kickoff text.
- **Naming is step 1.** The answer renames `main` through the same `site_admin` `update_agent` call the old step 4 rename offer used (`name`, `identity.name`, `identity.emoji`); declining keeps Ready. The old "Hey, I'm Player One" greeting and the step 4 offer are gone; the language question follows the naming.
- **Operator card.** New cards start as "Player One" (`OPERATOR_CARD_PLACEHOLDER_NAME`); the old placeholder "Operator" (`LEGACY_OPERATOR_CARD_PLACEHOLDER_NAME`) still reads as "no name" and is never rewritten. `getOperatorIdentity().displayName` answers "Player One" for either, so the sidebar account card and the chat's user row show it. `operatorCardName` stays undefined for both, so the A2A wire still never sends a made-up name and `onboarding_complete` still fills the name.
- **Agent's view of the operator.** `buildOperatorPromptBlock("notes")` now says "The operator has not given their name yet, so they go by Player One until they do." for an unnamed card (an empty card is no longer silent in the operator's own chats). The name-only block (sandboxed or hosted turns) still says nothing without a real name.
- **Main agent "Ready".** Seed config `ops/deploy/1p.json` (fresh installs only: `copyFileAtomicMissingOnly`), the main built-in profile (seeded once into `profile.json`; the boot seeding now prefers the name in the agent's registration, so an older install is not renamed), and the fallbacks for an unnamed main: `listAgentsForGateway` (UI roster), the prompt's Runtime footer `name=`, the agent registry record name, and `resolveAssistantIdentity` (which also now reads the entry's `name` before falling back).
- **Identity anchors.** `nano-main-identity` said "You are Player One, a multi-agent platform", which now collides with the operator's default name; it reads "You are the lead agent of Player One ... Your own name is the operator's to give: it is the `name=` in your Runtime footer." `system-knowledge` says "an agent of Player One".

## Not changed, on purpose

- No stored name is migrated: an existing main named "Player One" keeps it, and a card holding "Operator" keeps it on disk.
- The UI's pre-read fallback for the operator (`OperatorIdentityContext`, "You") is unchanged: it is "not read yet", not "no name".
- The Contacts page shows a legacy card's stored "Operator" as stored (it reads the card, not the identity).
- An unfinished onboarding on an older install with main still named "Player One" gets the new playbook through `refreshUnfinishedBootstrap`; its opening line says it has no name while the header shows "Player One", until the operator answers.

## Current retrieval

- an internal note
