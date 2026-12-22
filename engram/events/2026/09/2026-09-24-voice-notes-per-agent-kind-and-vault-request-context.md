> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Voice notes per agent kind (#747) and Vault request context (#753)

Lane {u747}, 2026-09-24, branch `lane/u747-753`. Not deployed at the time of writing.

## #747: what a webchat voice note needs from the agent

The recorder uploads the clip into the CHAT AGENT's registered `kind: "agent"` workspace (`prepareVoiceMediaPending` in `ui/src/hooks/useChatSync.ts`, through `uploadChatAttachment(gateway, options.agentId)`), then sends `chat.appendMessage {startTurn: true}` with a `<chat-attachments>` manifest whose ref carries `origin: "voice-recorder"`. `runtime/src/gateway/server-methods/chat-append.ts` transcribes those refs (`transcribeAudioAttachmentRefs`, Groq `whisper-large-v3-turbo`) and delivers the transcript text through the session-input queue. The agent needs no tool for a voice note. Speak Back (`audio_say`) and calls do need the agent's own voice path.

Verdict per kind, each checked live on dev-host (runtime build of 2026-09-24):

- Sandboxed: works. A clip uploaded to `test-agent`'s workspace and sent through `chat.appendMessage` was transcribed and answered. The composer now shows the microphone for a sandboxed agent and keeps Speak Back and calls hidden (`composerControlsForAgent` in `ui/src/lib/agent-detail-policy.ts`).
- Passthrough: does not work. `chat.appendMessage` refuses the agent before anything else ("chat.appendMessage unavailable system agent", `rejectUnregisteredPluginChatAppend` in `reserved-engram-session.ts`, `FALLBACK_AGENT_ID`). Microphone stays hidden. Enabling it means admitting passthrough to that append, which is a deliberate guard.
- Remote (an imported a2a agent): does not work. The imported agent has no local workspace (`workspace.list {agentId, kind: "agent"}` returns `[]` on dev-host.example.invalid for `test-dev-host` and `test-testy`), so the upload throws "No registered workspace found"; and `sendToRemoteAgent` sends `chat.send`, whose A2A branch forwards text and offers manifest files without transcribing. Microphone stays hidden. Enabling it needs the voice upload to go to the default agent's workspace (as attachments already do, `uploadAgentId` in `AgentRuntimeProvider.tsx`) and transcription of voice-recorder refs in the `chat.send` A2A branch before the forward.

The cross-browser half of #747: the chat page decided the controls for `selected`, the agent resolved from the PROJECT-SCOPED list, which falls back to a list position when the chat's agent is not in it; the project scope is stored per browser. The controls now follow the agent the session key names, looked up in the whole roster (`resolveChatAgent`), with the selection only as a fallback before the roster arrives. `AgentRuntimeProvider` already resolved the chat agent this way for its own remote check.

### Live-probe recipe (dev-host, test project)

- Speech without a TTS bill: dev-host's ffmpeg has `flite`. `ffmpeg -nostdin -f lavfi -i "flite=text='...'" -c:a libopus voice.webm`. Without `-nostdin`, ffmpeg inside `ssh host 'bash -s' < script` eats the rest of the script from stdin and the script dies with an unbound variable.
- Upload as the recorder does: `POST /__jobs__/workspace-upload/start {workspaceId, path, totalBytes, overwrite}`, `PUT .../chunk?uploadId=&offset=0` with the bytes, `POST .../complete {uploadId}`, all with the gateway token on 127.0.0.1:18789 (read on the host, never printed).
- `session_index.setProject` first, then `chat.appendMessage` with the manifest, `displayText: "Voice note"`, `startTurn: true`; read the reply with `chat.history`.
- Clean-up as the Trash page does: `trash.move`, then `sessions.delete {key, purgeTranscript: true, sessionId, trashEntityType: "chat"}`, then `trash.purge {type: "chat", key, verifiedSessionKeys: [key]}`. A bare `trash.purge` refuses ("Not every linked chat was verified as deleted"). A `setProject` on a key that never became a session leaves a ghost `session_index` row with an empty `sessionId`; `session_index.delete` removes that one.

## #753: Vault request context

- A: `projectDisplayName` said "the current project" whenever the project matched the one passed as current, and `useRequestQuestion` passed the same id for both. The operator reads these in the bell, where there is no current project, so it now always names the project (by id when it has no record); an access request target with no project is "every project". `access_request`'s `reason` parameter now says the operator reads it.
- E: the exec guard's Process inspection request (`checkVaultExecProcessInspection` in `runtime/src/vault/exec-use.ts`) now gets a bell entry, deduped as `vault-capability:<requestId>`, the key `capability_request_decide` already cancelled on although nothing created it before. The refusal has two sentences (`PROCESS_INSPECTION_REFUSAL`, `PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED` in `bash-tools.exec-host-gateway.ts`): a request is waiting, and this chat is not resumed when the operator decides; or no request could be raised. A capability decision still resumes nothing: `decideCapabilityRequest` has no callback, although the store keeps the latest `sessionKey` as if one were planned.
- C: the operator's `listAccessRequests` carries each item's title from the service's metadata index, and the list page names the item on each row. Capabilities are their own section, and approving one goes through a review dialog.
- B: a `?request=` link to a request neither pending queue holds shows "already approved, denied or expired" with a link to Activity. The list page decides only when both queues answered and the item queue covers every project.
- D (the card's closed Details toggle) was left as it is, deliberately.

## Current retrieval

- an internal note
