---
name: flowdown-compiler-credentials
description: How a Flowdown Node artifact loads credentials (workspace config/credentials/<service>.json + <NAME>_CREDENTIALS_PATH env var) and how RUN SKILL references in the source flow flow through to the bound LLM (artifact passes config.skills as the `skills:` option to rt.callAgentText / rt.ask_agent / rt.ask_human; the gateway resolves bodies and auto-prepends them - no hand-rolled skillPreamble, no inlining at compile time). Load when the source flow needs external-service credentials or references skills via RUN SKILL.
color: indigo
emoji: "🔑"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "🔑"
---

# Flowdown Compiler — Credentials and skill references

## Credentials

Live at `<workspace>/config/credentials/<service>.json` as plain JSON.
Declare what the artifact needs in `manifest.bindings.credentials`. The
runtime sets `<NAME>_CREDENTIALS_PATH`; the artifact does
`fs.readFileSync` and parses.

```js
const creds = JSON.parse(readFileSync(process.env.ZENDESK_CREDENTIALS_PATH, "utf8"));
// creds.subdomain, creds.email, creds.token  -- whatever the operator wrote
```

If a credential file is missing, stop and tell the build chat — the
chat collects from the operator via `user_prompt secret`. Don't collect
secrets from inside the worker.

### Common service / credential names

These are the names the rest of the stack already uses. Reuse them so
the build chat and provider artifacts find the same files:

| Service                                  | Credentials file                              | Env var                                    |
|------------------------------------------|-----------------------------------------------|--------------------------------------------|
| Telegram bot                             | `telegram.json` (`{ botToken }`)              | `TELEGRAM_CREDENTIALS_PATH`                |
| IMAP mailbox (Gmail, Fastmail, ...)      | `imap.json` (`{ host, port, secure, user, pass }`) | `IMAP_CREDENTIALS_PATH`                |
| SMTP outbound (direct from artifact)     | `smtp.json` (`{ host, port, secure, user, pass, from }`) | `SMTP_CREDENTIALS_PATH`            |
| Zendesk / Stripe / GitHub / Notion / ... | `<service>.json` whatever shape the operator filled in | `<SERVICE>_CREDENTIALS_PATH`        |

For email specifically: inbound monitoring (channel.message events)
flows through the email channel plugin; direct outbound from the
artifact (IMAP APPEND-to-Drafts, raw SMTP) uses the credential files
above. Operator-bound outbound goes through `rt.notify_human` /
`rt.ask_human` — those resolve the channel via the contacts directory
and don't need credential files in the artifact.

## Skills referenced from the flow — pass them through to the bound LLM

If the source FLOW.md uses `**RUN SKILL:** \`<name>\`` inside a step
(typically a step that also issues `ask_agent` or `ask_human` with a
session-bound mediator), do this in the artifact:

1. **Populate `defaultConfig.skills`** with the array of skill names
   referenced from that step. Two reasons it's config not a code
   constant: the operator can add/remove skills from
   `/manage/flows → Configs` without a recompile, and skill renames
   don't require touching artifact code.

2. **Pass `config.skills` to `rt.callAgentText` / `rt.callAgentJson`
   via the `skills` option.** The gateway resolves each name to its
   SKILL.md body (workspace → role → global → child catalogue, same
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

   Why this shape — the **prior** pattern (deprecated 2026-05-18) was
   to prepend a `skillPreamble` instructing the bound LLM to call
   `skills_load` itself. That pattern shipped the
   `<skills_load names="..." />` directive in the prompt, which models
   bound to skill-aware agent profiles would sometimes echo back into
   their text response — landing as literal markup in customer-facing
   Zendesk drafts, Slack replies, etc. (real failure: session
   `47318df3-...` on 2026-05-17). Passing the body in directly removes
   the `<skills_load>` directive from the prompt entirely, so there is
   nothing for the model to echo.

3. **The body is loaded at RUNTIME, not compile time.** The artifact
   just declares names; the gateway reads the live SKILL.md off disk
   on every call. Edits to the skill take effect immediately — no
   recompile — and the artifact stays small. Don't template the body
   into the prompt at compile time and don't copy/paste the rules
   into `buildDraftPrompt`-style helpers.

4. **Trust the linter.** R2 and C2 verify that every `RUN SKILL`
   target is declared and present in the catalogue before the compile
   is allowed. If you're here at compile time, the skill exists; don't
   second-guess it from the worker.

5. **Skill resolution happens server-side.** The gateway loads the
   SKILL.md bodies via `flow.runtime.skills.resolve` (workspace → role
   → global → child catalogue) and prepends them. The bound LLM does
   not need to call `skills_load` itself — the body is already in its
   prompt. The `nano-skill-loading` / `universal-skills-manager`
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

   The exact failure on 2026-05-17 (session `47318df3-...`,
   zendesk-draft-replies): a draft was posted to a Zendesk internal
   note as

   ```
   <skills_load names="easyone-zendesk-draft-reply" />
   {"body":"Hi,\n\nThanks for checking. Could you please share a bit more detail..."}
   ```

   — both the `<skills_load>` directive the LLM had been instructed to
   call AND a JSON wrapper, posted verbatim into Zendesk. The bug was
   patched per-flow with a `cleanDraft` function; this section makes
   that the default pattern for every flow.

   Generate this helper into every artifact that has a non-empty
   `config.skills` and a human-visible agent-call output:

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
