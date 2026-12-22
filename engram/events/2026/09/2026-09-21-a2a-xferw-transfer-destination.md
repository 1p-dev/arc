> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A file transfer: where a received set lands, and five facts about workspaces and addresses that nothing had tested

Lane `{xferw}`, 2026-09-21, wiring agent sharing onto the instance transfer component (`runtime/src/instance-transfer/`, built externally, never edited by this lane). One increment on main as `d6cf6aecd` (lane `22b8ed4cf`): `runtime/src/a2a/files/transfer-destination.ts` and its test. The adapter itself is NOT built; the lane handed over before it. The round's lane record has the port-by-port plan.

## The rule: the destination is chosen by asking who READS it

A chat is told that files "arrived in folder X". That is a lie unless the party the files are for can open X. So `resolveA2aTransferDestination` has three arms and no host or importer branch, because the chat's own agent decides all three: a chat filed in a project lands in that project's default workspace, written by the instance's default agent through the chat's own project link; otherwise it lands in the OWN workspace of the local agent the chat belongs to, under that agent's own authority as canonical owner; only when the chat's agent has no local resource principal, which is a person's direct chat with an imported agent, does it land in the default agent's own workspace, which the person opens in the workspace UI. The folder is `inbox/<8 hex of sha256(setId)>`, chosen by this instance, so no peer-chosen string is needed to say where a set landed and two sets with the same relative paths never meet.

Ruled by the round's coordinator, on this lane's proposal: count and total size are the only things said about a set in model-visible text, in any state. Names live in the entry's `data` for a card. Numbers cannot carry an instruction, and a set may hold hundreds of names.

## Five facts worth keeping

**`resolveSessionProjectWorkspace` answers null for a chat in the DEFAULT project, by design.** Its header says such a session's work belongs in the agent workspace. A hosted A2A chat is filed in the publication's project, else the default project (`a2a/conversation/admission.ts`), and an importer's chat made by a send gets no project at all (`gateway/server-methods/chat.ts` passes none). A rule of "the chat's project workspace, else refuse" would therefore have refused every file on both sides for an agent published without a project.

**An agent's workspace is private to it, in both directions, measured through the real `requireWorkspaceFileAccess`.** The hosted agent is refused `workspace_owned_by_another_agent` on the default agent's workspace, and the default agent is refused the same on the hosted agent's. "Write everything as the default agent into the default agent's workspace" tells a host's agent about a folder it cannot open.

**A non-owner DOES get `manage` on a project's default workspace through the chat's project link.** The store refuses a default workspace whose project link is not `manage` (`setProjectDefaultWorkspace`), so this is structural. With no session in the caller context the same actor is refused `workspace_in_another_project: ... this caller has no project context`, and from a chat in another project it is refused the same code naming that project. The authority is the chat's project scope and nothing the agent holds.

**A person's workspace UI never passes through the agent access layer.** `gateway/server-methods/workspace.ts` makes no call to `requireWorkspaceFileAccess`: `workspace.files.list` serves any REGISTERED workspace by id under the client's method scope. So "can the person open it" is proved through that handler, and an agent context standing in for a person proves the wrong thing.

**There are two owners of "this instance's public address" and they read different variables.** The webhook's `getPublicBaseUrl()` (`flowdown/runtime/capabilities.ts`) reads `PLAYER_ONE_PUBLIC_URL`. A2A's `resolveA2aExpectedOrigin()` (`a2a/http/request-url.ts`) reads `PLAYER_ONE_GATEWAY_PUBLIC_URL` and its siblings, refuses a bind address, and is what a peer's signed `@authority` is checked against. Anything a peer will fetch with a SIGNED request must be minted from the A2A one, or every fetch is refused `wrong_origin` after the offer looked fine.

## Why none of this had been seen

Every earlier transfer fixture (`a2a/files/content-route.test-helpers.ts`) creates its workspace with `agentId` set to the very actor it then writes as. `isCanonicalOwner` answers before any project link is read, so those tests could never exercise a project link, and `workspaces/tools.project-default.test.ts` doubles both the resolver and the access check. A fixture whose actor owns the resource proves nothing about how a non-owner is admitted.

## Testing traps, each paid for once

A test that provisions a project creates a directory under the config home. The shared setup installs a throwaway HOME unless a live switch is set, but guard it anyway: refuse to run unless the workspaces root is under the temp directory, comparing the path as spelled and as the temp root really is, without `realpath` on the workspaces directory, which does not exist in a fresh home.

A bare `rejects.toThrow()` also passes on an unknown workspace. Capture the real message to a file, because console output is swallowed under this vitest config, then pin the reason.

A case about a special principal (a jailed agent) needs a positive control that the principal was read as such, here `isAgentJailed`. Otherwise it is the plain case again and passes for the wrong reason.

oxlint and tsgo print nothing on success. A silent zero earns trust once, through a control: a planted `"planted" | string` in a throwaway copy went red naming only that line, so oxlint does read explicitly named files with type-aware rules.

`createInstanceTransfer` calls `ports.localPeerId()` at CONSTRUCTION, and the port returns a string. The self peer exists only after the async `ensureSelfA2aPeer()`, so boot must await that before constructing the component.

## Not proved

That a jailed agent's own view of the filesystem shows `inbox/<tag>/`. The access layer admits it (pinned); the sandbox backend's file tools were not exercised and a unit test cannot see them.

## Current retrieval

- an internal note
