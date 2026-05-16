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
