---
name: bug-report-examples
parent: bug-report
description: Decision examples for the bug-report scope gate, feature-request boundary, local-agent handback, sanitised overall-goal wording and safe technical evidence. Load only when classification or redaction is uncertain.
tier: deferred
tags: [support, bug-report, feature-request, triage, privacy, examples]
metadata:
  openclaw:
    emoji: "🧭"
disable-model-invocation: true
---

# Bug-report decision examples

Classify by the remedy the user wants. Help with their work locally. Report an unresolved Easy fault or a requested change to Easy only after the relevant evidence checks. Until the mechanism is known, tell the user only that it might be a platform issue. Once known, describe the precise failure instead of using the generic label.

## Keep with the local Easy agent

| Request or event | Action |
| --- | --- |
| "Explain what an AI context window is." | Explain it locally. |
| "Which model should I use for writing proposals?" | Recommend and help locally. |
| "The answer was poor; help me improve the prompt." | Refine or retry locally. |
| A website displays a Cloudflare challenge or CAPTCHA. | Offer legitimate human verification or another authorised route. Do not bypass or report the challenge. |
| Google asks for MFA. | Let the user complete the normal verification flow. |
| A third-party service suspends the user's account. | Help find that service's recovery path. |
| An external API reports an exhausted account quota. | Help inspect the external account, wait, or choose an alternative. |
| An external site changed its form and an automation no longer matches. | Help update the automation when possible. Do not assume an Easy defect. |
| A paywall, bot rule or data-centre IP restriction blocks access. | Offer an authorised source or human route. Do not circumvent it. |

Use a plain handback such as: "This does not need a support report. I can help you with it here. The website requires human verification, which I cannot bypass, but I can help you take control and complete it normally."

## Report a possible Easy fault

| Easy behaviour | Action |
| --- | --- |
| Human browser takeover opens a blank or disconnected window. | Report the failed Easy handover. |
| The user completes external verification, but Easy never resumes the agent. | Report the failed resume behaviour. |
| An Easy Save control does nothing after local checks. | Report the unresolved interface fault. |
| The agent loses an uploaded file after an Easy tool call. | Report the platform state or tool failure. |
| Easy attributes a provider failure to the wrong provider or error type. | Report the misleading platform error. |
| A connected account shows ready, but every Easy operation says disconnected. | Report the inconsistent Easy connection state. |
| A job completes, but Easy never returns the result to the originating chat. | Report the delivery failure. |

## Record as an Easy feature request

| Requested change | Action |
| --- | --- |
| Automatically offer human takeover when a CAPTCHA appears. | File a feature request for an Easy handover. |
| Resume browser work cleanly after human verification. | File a feature request if the capability is absent rather than broken. |
| Explain whether an error came from Easy or an external service. | File a feature request for clearer attribution. |
| Warn before an automation reaches a step requiring human login. | File a feature request for an Easy warning or handoff. |
| Add a guided model chooser for users unfamiliar with AI. | File a feature request for the Easy interface, not an AI lesson for support. |

## Same event, different outcome

| Event | Desired remedy | Classification |
| --- | --- | --- |
| Cloudflare challenge appears | "Get past it for me." | Local help within legitimate limits; no report. |
| Cloudflare challenge appears | "Let me take control and complete it." | Use the existing handover locally. |
| Cloudflare challenge appears | "Easy should offer takeover automatically." | Feature request. |
| Human takeover opens but does not work | "Fix the failed takeover." | Possible Easy fault; check local evidence first. |
| A model gives a weak answer | "Help me improve it." | Local assistance. |
| Easy drops the task after a model or tool transition | "This keeps breaking the workflow." | Possible Easy fault; check local evidence first. |

## Sanitised overall goals

| Unsafe detail | Safe report wording |
| --- | --- |
| Exact prompt, company names and requested output | "The agent was preparing a business document." |
| Recipient names, addresses and email subject | "The agent was scheduling an email to a contact group." |
| Private document title and contents | "The agent was summarising a private document." |
| Account name, private URL and login details | "The operator was connecting an authenticated external service." |
| Named products, customer details and account identifiers | "The agent was gathering public product information from an external website." |

Keep enough functional context to explain why the Easy feature was being used. Remove the exact prompt, verbatim conversation, names, contact details, private subject matter, file contents, account details, URLs, IDs and credentials.

## Technical evidence examples

For tool or system failures, include a separate `Technical evidence` section. Copy facts from visible tool results, system entries, the prompt's `Component versions` block or bounded read-only evidence. For service, channel and flow failures, check bounded gateway logs around the event before selecting the report path. Never infer missing values.

```text
Technical evidence:
- Easy version: Gateway v0.3.95
- Failure time: 2026-07-25T14:07:31+02:00
- Tool or subsystem: browser human takeover
- Operation: transfer control to the operator
- Error: WebSocket closed with code 1006 before takeover connected
- Attempts: 2, at 2026-07-25T14:07:31+02:00 and 2026-07-25T14:08:04+02:00
- Relevant logs:
  2026-07-25T14:07:31+02:00 [browser] takeover connection closed before ready (1006)
  2026-07-25T14:08:04+02:00 [browser] retry ended with the same failure
```

Use the running version shown in the current `Component versions` prompt block. For component-specific failures, include the relevant Gateway, Fold, Voice or Search version. A version recalled by the user is useful context but is not a verified running component version. Record timestamps as ISO 8601 with `Z` or an explicit UTC offset. If an exact time or version is unavailable, write `Unavailable` and state which source was checked. Omit the `Technical evidence` section for a pure feature request with no tool or system failure.

Include only the smallest log window that proves the failure. Keep timestamps, component, event name, tool name, status or error code and sanitised error text. Remove credentials, tokens, request bodies, prompts, conversation text, file contents, names, contact details, private paths, URLs and user or tenant identifiers. Do not read a full session or transcript to build a report; use an exact event or narrow time range. Full transcript access requires the user's explicit confirmation.
