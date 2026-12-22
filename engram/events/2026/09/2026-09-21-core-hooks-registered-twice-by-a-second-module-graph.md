> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The core prompt hooks were registered twice by a second module graph, and every turn built its prompt twice (lane hostfix, 2026-09-21)

Another occurrence of the class in an internal note, and the same hook as that document's first row (`before_prompt_build`, 2026-03-19). Append it to the table there.

## How it showed

Lane hostrules put one reminder line on the model-bound tail of a chat another instance started. The next two-instance pairing journey failed at its first crossing message: the owner's hosted transcript held the reminder TWICE in one turn, and the harness had echoed the platform's trailing block instead of the person's message, so the echo crossed to the other instance. It read as "the new line is written twice". It was not. The line only made an older doubling visible, because for once something echoed the tail.

## What was measured

One single-instance diagnostic: a fresh home, a full boot, a LOCAL chat, temporary logging that was removed afterwards (the tree was checked byte-identical to its commit).

- The process's own ESM copy of `agents/prompt/register-core-hooks.ts` registered the trio (bootstrap filter, assistant images, prompt builder) 49 seconds into the boot.
- About three minutes later a SECOND copy of the same module, evaluated by the plugin loader's jiti, registered the trio again: `already=false,false,false total=4`. Its stack ran jiti, `pi-embedded-runner/compact.ts`, `agents/bootstrap-files.ts`, `agents/bootstrap-hooks.ts`, `register-core-hooks.ts`.
- The turn then ran `before_prompt_build` with `handlers=2 distinctFns=2`, both under the core id, and two builder instances each built the context.

The cause is two lines. `plugins/core-registrations.ts` keeps its state on a `Symbol.for` slot, exactly so that "the plugin loader's second module graph must find the same registrations, not build a second set", but `registerCoreHookInstallers` deduped with `state.installers.includes(install)`, which is FUNCTION IDENTITY, and identity is per graph. The slot was shared and the guard could not see that two entries were the same installer. `mergeBeforePromptBuild` then CONCATENATES what two handlers return, so the final system context and the whole model-bound tail were each sent twice. `systemPrompt` survived only because that one field is replaced rather than concatenated.

The kept two-instance home agrees. On the owner's first boot, turns one and two show two `[skills-visibility]` builds per run, the line doubled, and 37,819 input tokens. On its second boot, turn three shows one build, the line once, and 33,093 input tokens DESPITE two more messages in the chat: about 19 KB of system prompt had been going out twice. Five builds for three runs in that log.

## Why the existing test did not catch it

`core-registrations.test.ts` already had "two activation passes leave one core registration per hook". It re-registers the SAME function objects, so an identity check satisfies it. It models two passes in one graph, never two graphs. A pin for this class has to hand the registrar a different function under the same name.

## The fix

Installers are keyed by NAME (`hasCoreHookInstaller`), so a second graph's copy is a no-op by construction. `Function.name` survives jiti's transpile: the diagnostic printed the same three names from both copies. An installer with NO name falls back to identity, on purpose: keying those on `""` would keep the first and silently drop every other one's hooks, which is worse than running them twice, and the flip's replay in `gateway/player-one-registrations/install.ts` passes exactly that shape (an arrow written inline in an array literal has no inferred name; one assigned to a `const` does). `hosted-turn.ts` and `builder-hook.ts` were deliberately not touched: a dedupe of the line there would have hidden the symptom and left the final system context doubled.

Proved by one mutation, seen red and restored byte for byte: with the identity check put back, four tests fail, among them `expected 2 to be 1` handlers and the real-tail pin's `expected 3 to have a length of 2`, which is the kept home's doubled line reproduced over the real road from a real `server` row to the text a provider is sent.

## What is evidence and what is not proved

- PRODUCTION: evidence, not proof, that tenants do not pay this. The coordinator read the gateway log of a second real instance, a dist build in a container: one `[skills-visibility]` build per turn, on two turns. So on that evidence the doubling is an artefact of instances run from source under tsx, where jiti compiles its own copy of core (3,739 modules in one worktree's jiti cache, among them its own `core-registrations`, `hooks` and `builder-hook`). Test instances and dev instances run that way. Nobody has shown that a dist build cannot take the same door.
- THE JITI-SIDE IMPORTER IS HALF-NAMED. The diagnostic cut its own stack at sixteen frames, below whatever imported `compact.ts`. From the `email` extension's graph the only lazy door to `register-core-hooks.ts` is `context-engine/delegate.ts`, which fires on a real compaction, and none had run. Six files import `compact.ts` statically. A second diagnostic was ruled out as not worth the box time once the fix was correct by construction.
- WHY THE SECOND BOOT WAS SINGLE is not shown. It is consistent with the jiti door not being taken on a warm home.

## The same hazard, read from the code and NOT fixed

Four of the six registrars in `plugins/core-registrations.ts` would double under a second graph. Commands (keyed by name) and HTTP routes (keyed by path) are safe. `registerCoreToolFactory` and `registerCoreService` are bare `push` with no key at all, and the tool registrar's own comment says a factory registered on both sides "would serve the tool twice in one turn". Their caller, `gateway/player-one-registrations/install.ts`, guards itself with `let installedResult`, a MODULE-LOCAL variable, which is the pattern this class forbids: a second graph's copy of that module would find `null` and run again. No road to it was found: by a static walk neither that file nor `agents/tools/core-tools-install.ts` is reachable from the `email` extension's graph, eagerly or lazily, nor from the one jiti door that was measured, and at the jiti registration the installer count was four (the flip's one and the native trio), so the flip had run once. That walk is regex-based and started from one extension, so it is a reading, not a proof. Moving `installedResult` onto a `Symbol.for` slot and keying services by their `id` is the repair if it ever fires.

## The harness half

`agents/test-harness/server.ts` took its cue (the default echo, a typed command, the compaction envelope) from the last user-role text, which is now the platform's trailing `[System message]` block. The cue is now the last thing a PARTY wrote, within the newest input only: the user-role items after the last item of any other role, passing over blocks that start with `SYSTEM_MESSAGE_MODEL_PREFIX` (imported, never restated). Bounded that way so a turn the platform itself started keeps its old answer, and so a `FAIL 503` typed turns ago cannot fire again on every later platform-driven turn. The red journeys were the ones relying on the DEFAULT ECHO; a scripted `text` step never reads the request. All three wires take the cue from one function: the first attempt changed only the Responses path, the new tests caught it, and the kept home's first hosted turn had in fact run on the Anthropic wire.

## A trap worth keeping

A background runner reported "exit code 0" for a test run whose own marker read `NAMED_RC=1`: the wrapper's status is the trailing `echo`'s, not vitest's. Read the marker the run writes, never the shell's word for it.

## Current retrieval

- an internal note
