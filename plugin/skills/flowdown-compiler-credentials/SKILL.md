---
name: flowdown-compiler-credentials
description: How a Flowdown Node artifact loads credentials (workspace config/credentials/<service>.json + <NAME>_CREDENTIALS_PATH env var) and how RUN SKILL references in the source flow flow through to the bound LLM (config.skills + skillPreamble in the prompt - no inlining of skill body). Load when the source flow needs external-service credentials or references skills via RUN SKILL.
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

2. **Prepend a `skillPreamble` to the prompt / goal** passed to
   `ask_agent` / `ask_human`. The pattern (verbatim from the
   `agent-classify.mjs` and `customer-conversation.mjs` templates):

   ```js
   const skillPreamble = (config.skills?.length ?? 0) > 0
     ? "Before answering, load these skills BY NAME via `skills_load` " +
       "and follow their guidance — do not improvise from the skill " +
       "name alone:\n" +
       config.skills.map((s) => `  - ${s}`).join("\n") +
       "\n\n"
     : "";
   ```

3. **Do NOT inline the skill body into the prompt.** The whole point
   is that the skill lives in `<workspace>/skills/<name>/SKILL.md` (or
   the plugin skill catalogue) and the LLM loads the current version on
   every run. Templating the body in at compile time defeats the "edit
   skill, no recompile" property and bloats every prompt.

4. **Trust the linter.** R2 and C2 verify that every `RUN SKILL`
   target is declared and present in the catalogue before the compile
   is allowed. If you're here at compile time, the skill exists; don't
   second-guess it from the worker.

5. **No new runtime verb.** The "load this skill" instruction lives in
   the LLM-visible prompt, not in the runtime SDK. The bound LLM owns
   `skills_load` from its own tool catalogue — see `nano-skill-loading`
   and `universal-skills-manager`.

6. **Sanitise the agent response — REQUIRED when skills are passed.**
   Any artifact site that calls `rt.callAgentText` (or
   `rt.callAgentJson` returning a `text` field) and forwards the result
   to a human-visible surface (a Zendesk note, an email body, a Slack
   message, a draft reply, a public chat reply) MUST funnel the
   response through a defensive sanitiser before consuming it. Don't
   trust the prompt to keep the LLM disciplined — agents leak
   tool-call markup and JSON envelopes back into prose even when the
   prompt says "plain text only".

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

   Call site shape:

   ```js
   const response = await rt.callAgentText(prompt, { agentId, timeoutMs, metadata });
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
