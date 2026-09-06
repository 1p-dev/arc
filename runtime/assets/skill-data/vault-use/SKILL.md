---
name: vault-use
description: Hidden contract for finding Easy vault items and using immutable references in local commands, including permission, repeated use, grants, sessions and legacy recovery. Load when an agent needs an API key, password, private key or secure note.
parent: vault-router
tier: deferred
metadata:
  easy:
    emoji: "🔐"
disable-model-invocation: true
---

# Vault use

Use this workflow whenever an agent-controlled process needs secret-backed authority. Platform-owned provider, image, voice, channel and OAuth tools remain trusted server-side consumers and accept native vault references directly. Flowdown artefacts use their structured `rt.credentials` runtime.

## Contract

- A native reference such as `{ "source": "vault", "provider": "easy", "id": "..." }` identifies an item. `oc_vault` also returns its command form, `vault:{item-id}`. Neither carries the value or permission.
- New agent-created items belong to that agent in the current project by default. The creator may share use, block an agent or add another owner inside that project. Ordinary agents search permitted names, descriptions, kinds, tags, aliases and dates; Main alone may search metadata across every project. Sandboxed and passthrough agents have no vault surface.
- Credential and private-key items are use-only. `secure-note` is readable only through an explicit read grant because its content enters model context.
- Use requires a matching grant scoped to the principal, project, item and lifetime. A project grant includes eligible agents added later. An explicit block wins over broader sharing.
- Bindings and broker capabilities are internal authority. Never request, print, copy or persist them. Agent-authored commands supply only immutable item references.
- Once selected, carry the native item ref through the active task and conversation TODO. Sharing, rotation and version changes retain the item ID. Treat access denial as a grant problem on that ref; search again only when exact lookup confirms the item is missing. Never put tenant refs in memory or shared skill notes.

## Workflow

1. Collect a user-provided value with a `user_prompt` secret field. The browser writes it directly to the vault and returns only its native reference. Add searchable metadata and persistence for a long-lived item.
2. When a fresh random secret is needed (a shared token, a signing secret nobody holds yet), call `oc_vault` with `{"action":"generate","name":"hooks-shared","kind":"api-key"}` plus optional `length` (16-256, default 32) and `format` (`hex`, `base64url`, `alphanumeric`, `printable`). The vault mints the value server-side and returns only the new reference; repeating the name rotates the item and keeps its reference. Pass `reveal: true` only when a person or an externally configured service must receive the value -- the receipt then includes it exactly once, and it enters the transcript.
3. When a command creates the value, call `exec` with `{"command":"some-cli create-key --raw","vaultImport":{"name":"service-api-key","kind":"api-key"}}` and make the command write exactly the secret to stdout. Easy suppresses the source stdout and stderr, stores the value under the creating agent in the current project and returns only the new reference. Never put that value in command arguments, tool JSON or a temporary file. When a call you make would hand back a new secret, make that call the `exec` command with `vaultImport` rather than reading the value and storing it afterwards: a secret that reaches this conversation is already exposed, and putting it on a command line to store it writes it into the approval record and the operator's chat as well as the process table.
4. Search with `oc_vault` before creating another item. Use the exact old ENV or saved credential name when known because legacy names are aliases. Results are fuzzy-ranked metadata candidates. If none is recognisable, omit `query` to browse every discoverable item and follow `nextCursor` until absent because migrated titles and descriptions may be generic.
5. If the item is not visible, ask Main to search all Vault metadata. Main may return a candidate ref, but must not share unrelated metadata or cross-project access. Request missing access with `oc_vault` `access_request`; operator-controlled and cross-project changes appear in the Vault UI. An owner may instead use `oc_vault` `share` with `access=use|read|owner|block` inside the item's home project. After `pending_operator_approval`, **end your turn cleanly**. The request waits for the operator in Easy, in this chat and in their notifications. Never say where it appears on screen -- not "above", not "below", not "at the top". You cannot see their screen, the position differs by channel and by what arrives next, and outside Easy there is nothing rendered to point at. Easy resumes this chat when it is approved or denied, so do not poll `access_request_status`, do not submit the request again, and do not ask the person to repeat the task. The callback reaches the chat that asked most recently: if you requested the same item from another chat, that other chat is not resumed and can read the outcome with `access_request_status`.
6. Put the command reference literally in the top-level execution command: `easy-vault somecommand --password 'vault:{item-id}'`. For tools that read ENV, use `easy-vault env API_KEY='vault:{item-id}' somecommand`. When the consumer takes the value on its own command line rather than from the environment, keep the expansion inside the protected child: `easy-vault env API_KEY='vault:{item-id}' sh -c 'somecommand --key "$API_KEY"'`. An outer-shell `$API_KEY` is expanded before `easy-vault` runs, so the command silently receives whatever that name holds in the calling shell -- nothing, or an unrelated value -- and still exits 0. For a private key, certificate or binary value that the tool must read from a file, use `easy-vault file KEY_FILE='vault:{item-id}' -- sh -c 'somecommand --key-file "$KEY_FILE"'`; the environment value is the temporary file path, not the secret. Treat `easy-vault` as the launcher, with the real consumer as its child command; it has no secret-printing command. A reference hidden inside a pre-existing script or generated file cannot be prepared by the runtime, and the `exec` `env` parameter is not a route for one: its values are passed through literally, so a ref there is refused with the `easy-vault env` form named.
7. Run the command. An existing grant is bound automatically without another Vault approval or token-spending Main turn; there is no per-command, purpose, destination or run approval. Easy opens the internal broker session just before the child starts and closes it when that process actually ends, including background execution and failures. Never call `oc_vault request` or `release` for ordinary exec. If access is absent, obtain one durable assignment: an owner may grant it inside the item's home project, while cross-project or operator-controlled access uses the Vault UI. Retry once assigned.

## Boundaries and recovery

`easy-vault` substitutes each authorised argument or ENV reference in the child, or writes file-mode material to an owner-only temporary directory for the lifetime of that child. The child and same-identity or privileged OS observers can therefore access the value. The supervisor removes exact raw values from stdout and stderr, but transformed, partial or encoded forms are outside that filter. Prefer a structured broker consumer when destination-level enforcement matters.

The protected child keeps interactive terminal behaviour, signals and exit status. It runs under the agent's private, durable runtime HOME rather than the runtime's shared HOME, so caches and setup performed by a vault-backed command persist, but unrelated CLI logins or config from the ordinary exec identity are not inherited. Keep non-secret portable config in the workspace or initialise it inside the same protected flow.

That isolated identity and elevation are exclusive, so a vault-backed command runs unelevated whatever the agent's own default is, and `exec` refuses one that passes `elevated: true`.

Analysable top-level chains and pipelines are supported when every `vault:{...}` reference remains inside its own `easy-vault` command segment. Heredocs, redirects, malformed shell, strict inline evaluation and obfuscation still fail immediately; simplify the shape or put the complete flow inside one quoted `easy-vault sh -c '...'` command.

Local vault authority never crosses an SSH hop, and the headless node host has none either: those commands continue without local credentials, and remote secret use there needs a separately trusted remote broker. A paired Easy Rider computer that declares `vault.substitute` is the exception -- write `vault:{item-id}` straight into the `exec` command or an env value with no launcher, the gateway resolves each grant you hold, the computer substitutes the value immediately before the command runs, and exact occurrences of it are scrubbed from the output; `easy-rider-use` has the rules.

If an item is missing, duplicated, still supplied through ENV or a file, or an active integration lost its binding, leave its legacy source intact and load `heal-vault-migration`. Retire plaintext only after every known consumer has been converted and tested.
