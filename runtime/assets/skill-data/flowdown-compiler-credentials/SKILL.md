---
name: flowdown-compiler-credentials
description: How a Flowdown Node artifact uses opaque vault bindings through `rt.credentials`, and how RUN SKILL references reach the bound LLM. Load when the source flow needs an external integration or references skills via RUN SKILL.
color: indigo
emoji: "🔑"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "🔑"
---

# Flowdown Compiler — Credentials and skill references

## Credentials

The sealed workflow carries a `credentials` entry for each credential the build chat resolved. Take the identity from there; you cannot reach the `connections` catalogue yourself, and a manifest that names a capability with no `connectionRef` or `bindingId` is refused by `flow_build` after everything else has passed.

A binding minted in a chat with `oc_vault request` is for that agent's own `exec` use: it belongs to the calling agent with proxy transport, and a flow run -- which opens as `flow:<workspace>:<name>` and needs structured transport -- can never open it. Flows bind what the seal carries.

Artifacts never read credential files, raw key environment variables, vault values or runtime tokens. When the integration exists in the `connections` catalogue, declare the connected account and required capability with its stable, non-secret connection reference:

```json
{ "credentials": [{ "name": "calendar", "connectionRef": { "source": "connection", "provider": "player-one", "adapter": "google-workspace", "id": "connected-account-id" }, "capability": "calendar", "access": "readwrite" }] }
```

The runtime translates that semantic declaration into an exact Vault destination policy and broker binding when the run starts. Durable agent/project assignment is the only credential approval; a run never creates a second purpose or destination approval. If assignment is missing, return the connection to the build chat, assign it once, then start the flow again. Do not replace the connection with a copied access token.

For a long-tail service without a connection adapter, declare an opaque broker binding prepared from an existing durable assignment:

```json
{ "credentials": [{ "name": "zendesk", "bindingId": "binding_…", "consumer": "flowdown:zendesk", "purpose": "create ticket notes" }] }
```

Find the item with `oc_vault`, then use its `request` action with the exact structured HTTP policy needed by the flow. An existing durable assignment creates the binding immediately. If access is missing, ask for it with `access_request`: the request waits for the operator, Arc resumes this chat when it is decided, and you do not need to poll. Once it is granted, retry `request`. Do not create a new agent tool for each business connection.

Use the named binding only through the runtime. The broker injects authentication and enforces its destination, method and path policy:

```js
const response = await rt.credentials.use("zendesk", {
  method: "POST",
  url: `${config.zendeskBaseUrl}/api/v2/tickets/${ticketId}/comments`,
  body: { body: note },
});
await rt.credentials.release("zendesk");
```

`request` is an equivalent structured HTTP verb. Never set `Authorization`, `x-api-key` or similar headers. Do not access `process.env` for credentials, spread it into a child process, or resolve a vault item directly.

Parallel calls through the same binding are safe. The runtime admits them through a bounded FIFO queue whose width matches the configured Vault concurrency, so `Promise.all` does not lose a request merely because the default width is one. The queue does not bypass request-count or rate limits, and it does not wait forever. Release a binding only after all of its queued calls have settled.

New artifacts use `rt.credentials`. `rt.vault` remains the compatibility alias for already-built safe artifacts.

If the automatic broker binding is missing, stale, file-based or needs an unsupported protocol, stop the compile and return it to the build chat via `heal-vault-migration`. Plaintext fallback is disabled. Dormant integrations are not migrated merely because a template mentions them.

Compilation-time setup commands are ordinary agent exec operations: use `player-one-vault` with literal `vault:{item-id}` references. Generated artefacts do not inherit that exec bridge and must keep using `rt.credentials`.

The explicit `request/use/release` calls above belong inside the generated Flowdown runtime only. Interactive agents pass stable refs to exec; Arc owns their internal binding and session lifecycle.

## Skills referenced from the flow — pass them through to the bound LLM

If the source FLOW.md uses `**RUN SKILL:** \`<name>\`` inside a step
(typically a step that also issues `ask_agent` or `ask_human` with a
session-bound mediator), do this in the artifact:

1. **Populate `defaultConfig.skills`** with the array of skill names
   referenced from that step. Two reasons it's config not a code
   constant: the operator can add/remove skills from
   `/manage/flows → Configs` without a code change, and skill renames
   don't require touching artifact code.

2. **Pass `config.skills` to `rt.callAgentText` / `rt.callAgentJson`
   via the `skills` option.** The runtime resolves each name to its
   SKILL.md body (active project → workspace → role → custom → global → child, same
   resolution order as `skills_load`) and auto-prepends the bodies as
   an instructional preamble before the bound agent reads your prompt.
   The artifact just declares which skills to apply:

   ```js
   const response = await rt.callAgentText(prompt, {
     agentId: config.agentId,
     timeoutMs: config.agentTimeoutMs,
     skills: config.skills,        // ← gateway auto-prepends bodies
     metadata: { step: "draft_support_reply", ticketId, skills: config.skills ?? [] },
   });
   ```

   Why this shape — the prior pattern was to prepend a
   `skillPreamble` instructing the bound LLM to call `skills_load`
   itself. That shipped a `<skills_load names="..." />` directive in
   the prompt, which models bound to skill-aware agent profiles would
   sometimes echo back as literal text into customer-facing output
   (Zendesk drafts, Slack replies, etc.). Passing the body in
   directly removes the directive from the prompt entirely, so
   there's nothing for the model to echo.

3. **The body is loaded at RUNTIME, not compile time.** The artifact
   just declares names; the runtime reads the live SKILL.md off disk
   on every call. Edits to the skill take effect immediately — no
   recompile — and the artifact stays small. Don't template the body
   into the prompt at compile time and don't copy/paste the rules
   into `buildDraftPrompt`-style helpers.

4. **Trust the linter.** R2 and C2 verify that every `RUN SKILL`
   target is declared and present in the catalogue before the compile
   is allowed. If you're here at compile time, the skill exists; don't
   second-guess it from the worker.

5. **Skill resolution happens server-side.** The runtime loads the
   SKILL.md bodies via `flow.runtime.skills.resolve` (active project → workspace
   → role → custom → global → child) and prepends them. The bound LLM does
   not need to call `skills_load` itself — the body is already in its
   prompt. The `nano-skill-loading` / `skill-marketplace`
   skills still apply for agents calling `skills_load` interactively
   (chat sessions etc.), not for flow runtime calls.

6. **Sanitise the agent response — defence-in-depth.**
   The primary leak vector (a `<skills_load>` directive in the prompt
   that the model echoes back) is gone once you switch to step 2's
   `skills: config.skills` shape — there's no directive to echo. But
   models still occasionally wrap responses in JSON envelopes or
   markdown fences even when the prompt says "plain text only", and a
   non-passthrough agent profile might still emit `skills_load`-shaped
   text from its own behaviour. So: any artifact site that calls
   `rt.callAgentText` and forwards the result to a human-visible
   surface (a Zendesk note, an email body, a Slack message, a draft
   reply, a public chat reply) SHOULD funnel the response through
   `sanitiseAgentText` before consuming it.

   The shape of bug this catches: a draft body posted to a human
   surface containing literal markup such as
   `<skills_load names="..." />` followed by a JSON envelope
   (`{"body":"..."}`) — the LLM echoed the directive AND wrapped its
   reply, both posted verbatim. The auto-prepend pattern removes the
   directive; the sanitiser removes the envelope.

   `sanitiseAgentText` ships in `runtime/assets/flowdown/runtime/js/helpers.mjs`.
   Reference implementation:

   ```js
   function sanitiseAgentText(text, opts = {}) {
     const jsonFields = opts.jsonFields ?? ["replyBody", "body", "text", "message", "content"];
     let out = String(text ?? "").trim();

     // 1. Strip tool-directive tags the model echoes back.
     //    skills_load is the common offender; xml-style tags in general are unsafe.
     out = out.replace(/<skills_load\b[^>]*\/?>/gi, "").trim();
     out = out.replace(/<skill_load\b[^>]*\/?>/gi, "").trim();

     // 2. If the body is wrapped in a JSON envelope, lift the field out.
     const first = out.indexOf("{");
     const last  = out.lastIndexOf("}");
     if (first !== -1 && last > first) {
       const candidate = out.slice(first, last + 1);
       try {
         const parsed = JSON.parse(candidate);
         if (parsed && typeof parsed === "object") {
           for (const f of jsonFields) {
             if (typeof parsed[f] === "string") { out = parsed[f].trim(); break; }
           }
         }
       } catch { /* not JSON, leave as-is */ }
     }

     // 3. Strip surrounding markdown fences.
     out = out.replace(/^```(?:json|text|markdown|md)?\s*/i, "").replace(/```$/i, "").trim();

     // 4. If a half-extracted JSON prefix slipped through, peel it.
     out = out.replace(/^\s*\{\s*"(?:replyBody|body|text|message|content)"\s*:\s*"?/i, "").trim();
     out = out.replace(/"\s*}\s*$/g, "").trim();

     // 5. Unescape literal escape sequences from a JSON-string pass-through.
     out = out.replace(/\\n/g, "\n").replace(/\\"/g, '"').trim();

     return out;
   }
   ```

   Call site shape (new — skills passed via the `skills` option, body
   auto-prepended server-side, response sanitised):

   ```js
   const response = await rt.callAgentText(prompt, {
     agentId,
     timeoutMs,
     skills: config.skills,                    // ← gateway prepends bodies
     metadata: { step, ticketId, skills: config.skills ?? [] },
   });
   if (response.status !== "completed") throw new Error(`agent failed: ${response.error ?? response.status}`);
   const clean = sanitiseAgentText(response.text ?? response.data?.text ?? response.data ?? "");
   if (!clean) throw new Error("agent returned empty after sanitisation");
   ```

   **Rules of thumb for what counts as human-visible**: posted to an
   external service, persisted to a database the operator reads,
   handed to `rt.notify_human` as the body, or returned from
   `rt.result(...)` when the parent of the flow renders it to a user.
   Anything that flows internally to another agent or pure programmatic
   consumer (a JSON-typed `rt.callAgentJson` whose schema validation
   catches malformed shapes) does not need sanitisation — the schema
   IS the guard.

   The Acceptance Review's "Real-fire smoke" item will catch this if
   the sanitiser is missing, but the smoke run posts a real draft to
   the real external service. Catching it at compile time (by
   emitting the sanitiser by default) is cheaper than catching it
   after a customer sees `<skills_load>` in a public reply.
