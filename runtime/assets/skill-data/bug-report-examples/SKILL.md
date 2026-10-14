---
name: bug-report-examples
parent: bug-report
description: Decision examples for the bug-report scope gate, feature-request boundary, local-agent handback, useful overall-goal wording, private-context approval and safe technical evidence. Load only when classification or privacy treatment is uncertain.
tier: deferred
tags: [support, bug-report, feature-request, triage, privacy, examples]
metadata:
  player-one:
    emoji: "🧭"
disable-model-invocation: true
---

# Bug-report decision examples

Classify by the remedy the user wants. Help with their work locally. Report an unresolved Player One fault or a requested change to Player One only after the relevant evidence checks. Until the mechanism is known, tell the user only that it might be a platform issue. Once known, describe the precise failure instead of using the generic label.

## Keep with the local Player One agent

| Request or event | Action |
| --- | --- |
| "Explain what an AI context window is." | Explain it locally. |
| "Which model should I use for writing proposals?" | Recommend and help locally. |
| "The answer was poor; help me improve the prompt." | Refine or retry locally. |
| A website displays a Cloudflare challenge or CAPTCHA. | Offer legitimate human verification or another authorised route. Do not bypass or report the challenge. |
| Google asks for MFA. | Let the user complete the normal verification flow. |
| A third-party service suspends the user's account. | Help find that service's recovery path. |
| An external API reports an exhausted account quota. | Help inspect the external account, wait, or choose an alternative. |
| An external site changed its form and an automation no longer matches. | Help update the automation when possible. Do not assume a Player One defect. |
| A paywall, bot rule or data-centre IP restriction blocks access. | Offer an authorised source or human route. Do not circumvent it. |

Use a plain handback such as: "This does not need a support report. I can help you with it here. The website requires human verification, which I cannot bypass, but I can help you take control and complete it normally."

## Report a possible Player One fault

| Player One behaviour | Action |
| --- | --- |
| Human browser takeover opens a blank or disconnected window. | Report the failed Player One handover. |
| The user completes external verification, but Player One never resumes the agent. | Report the failed resume behaviour. |
| A Player One Save control does nothing after local checks. | Report the unresolved interface fault. |
| The agent loses an uploaded file after a Player One tool call. | Report the platform state or tool failure. |
| Player One attributes a provider failure to the wrong provider or error type. | Report the misleading platform error. |
| A connected account shows ready, but every Player One operation says disconnected. | Report the inconsistent Player One connection state. |
| A job completes, but Player One never returns the result to the originating chat. | Report the delivery failure. |

## Record as a Player One feature request

| Requested change | Action |
| --- | --- |
| Automatically offer human takeover when a CAPTCHA appears. | File a feature request for a Player One handover. |
| Resume browser work cleanly after human verification. | File a feature request if the capability is absent rather than broken. |
| Explain whether an error came from Player One or an external service. | File a feature request for clearer attribution. |
| Warn before an automation reaches a step requiring human login. | File a feature request for a Player One warning or handoff. |
| Add a guided model chooser for users unfamiliar with AI. | File a feature request for the Player One interface, not an AI lesson for support. |

## Same event, different outcome

| Event | Desired remedy | Classification |
| --- | --- | --- |
| Cloudflare challenge appears | "Get past it for me." | Local help within legitimate limits; no report. |
| Cloudflare challenge appears | "Let me take control and complete it." | Use the existing handover locally. |
| Cloudflare challenge appears | "Player One should offer takeover automatically." | Feature request. |
| Human takeover opens but does not work | "Fix the failed takeover." | Possible Player One fault; check local evidence first. |
| A model gives a weak answer | "Help me improve it." | Local assistance. |
| Player One drops the task after a model or tool transition | "This keeps breaking the workflow." | Possible Player One fault; check local evidence first. |

## Useful overall goals and private context

The table shows the safe default for a public issue or a private ticket whose ordinary private context has not been approved. Do not redact so heavily that support cannot understand what the user was trying to do, what failed or which item was affected.

| Unapproved or public detail | Safe default wording |
| --- | --- |
| Exact prompt, company names and requested output | "The agent was preparing a business document." |
| Recipient names, addresses and email subject | "The agent was scheduling an email to a contact group." |
| Private document title and contents | "The agent was summarising a private document." |
| Account name, private URL and login details | "The operator was connecting an authenticated external service." |
| Named products, customer details and account identifiers | "The agent was gathering public product information from an external website." |

For a private support ticket, an ordinary detail the user volunteered may remain when it materially explains the fault. For example, `The 'Acme onboarding' project vanished from Projects after Save` is clearer than `A project vanished` and may be used if the user approves that exact project name in the final privacy check. Without approval, use `A named onboarding project vanished from Projects after Save`. Keep the functional symptom either way.

Never include health or medical information, payment or financial-account data, credentials, government identifiers, full prompts, full conversations, private file contents or other high-risk data, even with approval. Remove irrelevant private detail. Public GitHub issues always use the redacted form, and private-ticket approval never carries over to them.

## Technical evidence examples

For tool or system failures, include a separate `Technical evidence` section. Copy facts from visible tool results, system entries, the prompt's `Component versions` block or bounded read-only evidence. For service, channel and flow failures, check bounded runtime logs around the event with `logs_query` before selecting the report path. Never infer missing values.

```text
Technical evidence:
- Player One version: Runtime v0.3.95
- Failure time: 2026-07-25T14:07:31+02:00
- Tool or subsystem: browser human takeover
- Operation: transfer control to the operator
- Error: WebSocket closed with code 1006 before takeover connected
- Attempts: 2, at 2026-07-25T14:07:31+02:00 and 2026-07-25T14:08:04+02:00
- Relevant logs:
  2026-07-25T14:07:31+02:00 [browser] takeover connection closed before ready (1006)
  2026-07-25T14:08:04+02:00 [browser] retry ended with the same failure
```

Use the running version shown in the current `Component versions` prompt block. For component-specific failures, include the relevant Runtime, Fold, Voice or Search version. A version recalled by the user is useful context but is not a verified running component version. Record timestamps as ISO 8601 with `Z` or an explicit UTC offset. If an exact time or version is unavailable, write `Unavailable` and state which source was checked. Omit the `Technical evidence` section for a pure feature request with no tool or system failure.

Include only the smallest log window that proves the failure. Keep timestamps, component, event name, tool name, status or error code and sanitised error text. Logs are not user-volunteered private context: remove credentials, tokens, request bodies, prompts, conversation text, file contents, names, contact details, private paths, URLs and user or tenant identifiers. Do not read a full session or transcript to build a report; use an exact event or narrow time range. Full transcript access requires the user's explicit confirmation.
