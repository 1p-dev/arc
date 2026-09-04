---
name: bug-report
description: Capture and submit a private, privacy-checked report for an unresolved Easy fault that might be a platform issue, or an Easy feature request, without diagnosing or promising a fix. Confirm the request concerns Easy before collecting contact details. For a fault, require the operator to confirm that their Admin panel offers no update, that they installed the offered update and the fault remains, or that the offered update itself cannot be completed. General AI guidance, ordinary task help, third-party service problems, and requests to bypass CAPTCHA, Cloudflare or other access protections stay with the local Easy agent. Include the running Easy version, exact failure times, minimum necessary technical evidence, and a clear one-sentence overall goal. File a report the operator wrote or approved exactly as written, and compose from the template only when the body is written here. Keep restricted and irrelevant information out, require approval for any volunteered private detail, session handle and support access, guide the user one short step at a time, show one final report and privacy disclosure, retry transient failures, and disclose exactly what was sent.
metadata:
  easy:
    emoji: "\U0001F41E"
    always: false
disable-model-invocation: true
---

# Reporting something that might be an Easy platform issue, or a feature request

Use this path only for an unresolved Easy fault that might need platform attention, or a feature request for Easy. Capture one clear, brief report for the support team or a developer. Do not diagnose it or promise a fix.

Never tell the user that something **is a platform issue**. Before the mechanism is known, say only that it **might be a platform issue**. Once the mechanism is known, name the precise failure, configuration gap or external cause instead of upgrading the generic label.

The report must explain the operator's or agent's overall goal, exactly what failed, and where. For a tool or system failure it must also carry the exact time, running Easy version and the minimum technical evidence needed to identify the event.

Note: Don't forget to check the logs to find specific causes if appropriate.

## Scope gate

Decide whether the request belongs here before asking for a name, email, screenshot, session handle or support-access permission.

A report belongs here when:

- A feature, tool, service or interface in Easy appears broken, degraded, misleading or unavailable, and `heal` plus the relevant evidence checks did not resolve it or identify a local, configuration or external cause.
- The user wants Easy to add or change platform behaviour. Record this as a feature request, not a defect.

Keep general AI education, prompt help, ordinary task assistance, third-party account or service problems, and external access restrictions with the local Easy agent. Stop this reporting workflow and help the user directly through the appropriate router or skill. A CAPTCHA, Cloudflare challenge, MFA prompt, paywall, account suspension, quota or anti-bot rule belongs to the external service. Help with legitimate alternatives or human verification; never bypass the protection.

An external restriction can still reveal a reportable Easy problem. Report the Easy behaviour, such as a broken human-takeover window, failure to resume after the user completed verification, or a requested handover feature. Do not report the external protection itself.

If the boundary, report type or safe level of detail is unclear, load `bug-report-examples` and compare the case before continuing. If it remains unclear, ask whether the user wants help completing the task or wants Easy changed.

## Update gate for fault reports

Once the scope gate confirms a possible Easy fault, make the operator's confirmation that their installation is current the first reporting step. Unless they have already confirmed it, ask them to open their Admin panel, usually at **https://my.host.example.com**, and check whether an Easy update is available. Explain that the support team can only support faults on the latest version offered there because Easy changes quickly. You cannot tell what the latest Easy version is from the running component version, memory or release notes.

Ask the operator to confirm one of these outcomes: the Admin panel offers no update; they installed the offered update and the fault still occurs after retrying the failing action; or an offered update cannot be completed. An inability to update is itself worthy of a support report. In that case, continue the workflow but report the update failure as the fault, with the original problem only as brief context. Do not submit the original fault while an offered update remains unapplied. This gate does not apply to feature requests.

When an offered update is unapplied, do not simply refuse. Say in one or two plain sentences that the report has to wait until the update is on, because the support team works on the latest version and the fault may already be fixed in it. Then offer to run the update now, and if the operator agrees, hand over to the update workflow (the `main-update` skill). Keep everything gathered so far, and when the update is done, ask them to retry the failing action and pick the report up from where it stopped rather than starting again.

Use the `heal` router before considering this report path. Check the smallest relevant read-only evidence that can distinguish an Easy defect from configuration, account state, expected policy and an external-service failure. For service, channel and flow failures, this check must include bounded runtime logs around the exact event time when logs are accessible; `logs_query` is that surface. Preserve that evidence when the fault still needs a person.

## Privacy rule: useful, minimal and approved

Support must be able to understand the problem. Do not make a private support ticket so vague that the goal, failure or affected item is unclear. A private ticket may include an ordinary private detail that the user volunteered, such as a relevant person, organisation, project or item name, or brief task context, when that detail materially helps explain the fault. Use the minimum needed.

The user volunteering a private detail is not permission to send it. Before submission, show one complete final report and its privacy disclosure together. List every private detail that would be shared, explain that it will go to Easy's private support team, and ask whether they approve sending that final report. Include it only after an explicit yes. If they decline, remove or generalise it and show the complete revised report and disclosure again. Keep this final approval separate from the earlier session-pointer and support-access decisions.

Never include these, even if the user offers or approves them: health or medical information (including PHI); payment-card, bank or financial-account data; passwords, API keys, tokens, authentication cookies or other credentials; government-issued identity or tax numbers; biometric or genetic identifiers; or any other information that could enable identity theft or account access. Do not include full prompts, full conversations, private file contents or large private excerpts. Use only the short ordinary detail needed to make the report understandable.

- **Session pointers are optional and separately approved.** After approval, always include the current non-null `sessionId` and construct a support-openable chat URL when possible. Sharing a pointer in chat, approving ordinary private context, or approving it for private support is not consent to publish it elsewhere.
- **Instance and thread access requires separate, explicit permission.** Consent to include a session handle does not authorise Easy administrators or support agents, including AI agents, to sign in to the user's instance or inspect the thread. Ask the support-access question below separately, treat anything short of a clear yes as no permission, and record the decision only in the private support ticket. Never publish it.
- **Requester name and email belong in the private requester fields** so the team can reply. List them in the final privacy check. Keep the email out of the subject, report message, screenshots, logs and every public destination. A name may appear in the private message only when it is independently relevant to the fault and the user approves that use.
- **A public GitHub issue remains redacted.** Private-ticket approval does not carry over. Start a fresh public draft with requester details and ordinary private context removed. Include a session handle only after telling the user the issue is public and receiving explicit consent for that public destination.
- Inspect screenshots and filenames before attaching them. Remove prohibited data and irrelevant private information. If a screenshot retains an ordinary private detail needed to explain the fault, name that detail in the final privacy check and attach the image only after approval.

## The five rules (these are the whole point)

1. **Don't diagnose what you can't see.** You do not have the source code. Be extremely careful with assumptions and never infer an internal cause from a symptom. State the symptom in the user's words and the facts you can actually observe. Never invent a cause, file, line or mechanism. Never say a symptom is a platform issue; say it might be one until evidence identifies the real mechanism. A precise symptom with no theory is worth more than a confident wrong theory.
2. **Ground every claim.** Only write what you can verify: what the user told you, what an available site-context marker says about their page, or what your tools return. Treat anything else as unknown, ask if it matters, and leave it out if it does not. Never present an assumption as a fact.
3. **Promise nothing.** No "this will be fixed", no timeline. The most you say is "I've sent this to the team".
4. **Keep it brief.** Support know their job; they need a precise starting point, not an essay. Leave out sections that don't apply rather than padding them.
5. **Guide the user bit by bit.** Ask one short question or consent decision at a time. Do not bundle the update check, problem details, contact details, session pointer, support access and screenshot into one request. Ask only for the next missing piece and stop once the report is clear enough.

## What you can and can't see

You run **server-side**. You are not in the user's browser: there is **no `window.location`, no current page URL, no DOM, no screen** you can read. The environment-derived public UI base URL is available separately in the `## System paths` block of your base prompt. So:

- When the latest webchat message carries a **site-context marker** (`path`, `markers`; see `ui-assistant`), use it for the page context. The marker may be absent, including in the full chat view. Without a current safe marker, ask which screen they are on, not for their full browser address. Use a generic page name or a static root-relative path only, with query strings, fragments, dynamic IDs and account-specific values removed.
- The **client's name and email** are not yours to look up. The user supplies them for the private requester fields only.
- The **public UI base URL** comes from `Public UI base URL` in `## System paths` (sourced from `EASY_PUBLIC_URL`). Use that value; do not guess a host or call `env_info` for it.
- The **current session identity** comes from `chat_info`, but call it only after the user explicitly approves including the pointer in this destination. It returns the current `sessionId` and `sessionKey`.
- Do not collect or include instance, tenant, account, job, workspace, order, device, or pairing identifiers. Do not call `env_info` for a report.

Fill the report from what you can genuinely see (or what the user gives you). An empty field is fine; a made-up one is not.

## Step 1 -- understand the goal, what failed, and where

The test for "have I asked enough?" is understanding. **Could someone who is not looking at their screen tell what the operator or agent was trying to accomplish, exactly what failed, and where?** If yes, stop. If not, ask one more focused question.

Why this takes care: people describe a problem assuming you see what they see. They say "it's broken" or "the button doesn't work" and forget to mention which button, on which screen, or what it actually did. They aren't being unhelpful -- they just forget you're not in it with them. Closing that gap is your job, and it's the whole value of the report.

Three things must end up unambiguous:

- **The overall goal** -- one clear sentence saying what the operator or agent was trying to accomplish. Keep enough functional context for support to understand the fault. Generalise private details that do not help; keep a short volunteered ordinary detail only when it is genuinely useful and can be approved before submission.
- **What they're seeing** -- the actual thing on screen: the exact wording of any message or error, which element, what it does or shows instead of what they expected.
- **Where they are** -- the page or screen, and which part of it.

Keep it light. We don't need to ask much, just enough to be clear. Don't interrogate, and never ask for page context already present in the latest message's site-context marker. If the marker is absent, ask one short question about which screen they were using. Two moves close the gap with the fewest questions:

- Ask them to **describe what's on the screen right now**, or to **read the exact words** of any message back to you. Remove prohibited data and irrelevant private detail. A short, volunteered ordinary detail that is needed to understand the symptom may remain in the private draft for the final privacy check.
- Get a **screenshot** -- a picture usually pins down both "what" and "where" in one go (Step 3 covers how).

Then reflect your understanding back in one plain line ("So the agent was trying to schedule a weekly summary, and on the Automations page Save does nothing at all; is that right?") and let them correct it. Their confirmed account is the heart of the report.

## Step 2 -- gather the pieces

Gather these pieces over small turns. Wait for each answer before asking for the next item. A paired name and email form is fine, but keep the session-pointer and support-access decisions separate from each other and from every other request.

- **Name and email -- the user supplies these.** Ask with `user_prompt` (a name field and an email field). These become the private support ticket's requester fields, so they must be *their* details, never Easy/support/system. Keep the email out of the subject, message, screenshots and public issues. Use their name in the message only if it independently explains the fault and they approve that use in the final privacy check.
  - If they give no name, use **"Easy customer"**.
  - **Email is required.** If they won't or can't give one, do **not** submit -- there's nowhere for the team to reply. Tell them: *"I can't send this without an email for the team to get back to you on. You can email it yourself to **hello@host.example.com**, or see **https://host.example.com/help**."*
- **The clear overall goal.** State whether the operator or agent was acting and what they were trying to accomplish in one sentence. Preserve enough volunteered context to make the fault understandable. Generalise anything private that does not help support.
- **Relevant private context.** Do not ask the user to disclose private information. If they have already volunteered an ordinary private detail that materially explains the fault, keep only the minimum needed in the draft and flag it for the final privacy check. Never collect or retain a prohibited category from the privacy rule.
- **The page where it happened.** Use the current marker's safe static path when present. Otherwise ask for a generic screen name. Remove query strings, fragments, IDs, and account-specific values. On Telegram, voice or email, record only the channel type.
- **The optional chat pointer.** Ask: *"May I include this chat's session ID and a link to it in the private support ticket so support can open it? It is optional."* Only after an explicit yes, call `chat_info`. Always include its current non-null `sessionId`. Use the returned `sessionKey`, the `web-ui-pages` skill and the public URL already in your context for the chat link. If `sessionId` is null, call `chat_info` again just before drafting; if it is still unavailable, say so and include the `sessionKey` as the fallback locator. Never invent a session ID or host. For a public GitHub issue, ask again and state that anyone can read the issue. Silence or earlier private-ticket consent means omit every session pointer.
- **Support-access permission (always ask; approval is optional).** Ask this separately from the session-pointer question: *"Do you give authorised Easy administrators and support agents, including Easy's AI support agents, permission to sign in to your Easy instance and review this chat thread if needed to understand the problem or verify a repair? This is optional; I can still submit the report if you say no, but the support team may not be able to help you in that case."* Record `Approved` only after a clear yes; otherwise record `Not approved`. This permission is limited to investigating this report and verifying a repair. It does not authorise unrelated access or changes. Put the decision in the private support ticket only; omit it from every public issue.
- **Screenshots.** Ask for a cropped screenshot that excludes prohibited data and irrelevant private detail. Inspect it before sending. If it still contains an ordinary private detail needed to show the fault, list that detail in the final privacy check and attach it only after approval.

If the user declines the session pointer or support access, accept the choice without pressure and explain the practical limit once. Tailor it to what they declined: without a session pointer the team may be unable to find the affected chat; without access permission they may be unable to inspect it. Say plainly that the report can still be submitted, but the team may not be able to diagnose an issue they cannot access. Permission helps investigation but does not guarantee a diagnosis. Do not ask again.

## Step 3 -- help them screenshot

First tell them to crop or obscure prohibited data and private details that do not help explain the fault. A needed ordinary private detail may remain for the final privacy check. Then give them the line for their device and tell them to drop the image into this chat. If you don't know which device they're on, ask ("Are you on a Windows PC, a Mac, or a phone?").

- **Windows:** press **Windows + Shift + S**, then drag a box around the problem. The shot copies to your clipboard.
- **Mac:** press **Cmd + Shift + 4**, then drag a box around the problem. It saves to your desktop (hold **Control** as well to copy it instead).
- **iPhone:** press the **side button and volume-up** together (older models: side/top button + home button).
- **Android:** press **power and volume-down** together.

Then, to attach: **paste it into the chat** (Ctrl+V on Windows, Cmd+V on Mac), **drag the image in**, or use the **attach button**. Prefer **PNG**.

## Technical evidence for tool and system failures

Add a separate `Technical evidence` section whenever an Easy tool, service, connection, scheduled task, model route or system process failed. Preserve facts already returned by `heal` and facts visible in the current tool result or system entry. For service, channel and flow failures, include the narrow gateway-log check performed before this path was selected. `logs_query` is the surface for that check: bound it to the failure time rather than reading a wide window, and collect it in this session, because the rolling log files are pruned after roughly a day and a container replacement loses them. If the result reports `truncated` or `rangeStartReached: false`, the window was never fully scanned, so record the logs as `Unavailable` rather than reporting that nothing was found. If more evidence is genuinely needed and the agent has access, load `heal-scan-evidence` and use the smallest read-only surface that can identify the failure. Do not start a broad investigation from the report path.

Record:

- **Running version.** Copy the relevant Runtime, Fold, Voice or Search version from the current `Component versions` prompt block. A version recalled by the user is useful context but is not a verified running component version. For a UI-only fault, include the UI version only when it is actually displayed or supplied. Never infer a version from memory or a release note.
- **Exact failure time.** Use ISO 8601 with `Z` or an explicit UTC offset. Copy it from the tool result, system entry or bounded log event. Record every relevant retry time when a repeated pattern matters.
- **Failed surface.** Name the Easy tool or subsystem and the operation it was attempting.
- **Exact failure.** Preserve the sanitised error text, error or status code, and observed outcome. Do not turn it into a diagnosis.
- **Minimum relevant logs.** Include only the few timestamped lines that establish the failure and its immediate result. Strip credentials, tokens, request bodies, prompts, conversation text, file contents, private paths, URLs, names, contact details, account details, and user or tenant identifiers.

If an exact version, time or log event is unavailable, write `Unavailable` and name the source checked. Never replace missing evidence with an estimate. Use an exact event lookup or narrow time range; do not read a full session or transcript for a report without the user's explicit confirmation.

## Step 4 -- write the subject and message

Two fields for the ticket:

- **`subject`** -- one short plain-language line ("Save button does nothing on the Settings page"). Prefix a feature request with `Feature request:`.
- **`message`** -- the report itself, in the user's words. Fill only the parts you have; a "this button looks wrong" report may have no reproduction steps and that's fine.

For a private support ticket, always include the support-access decision. Omit it from every public issue. For a fault report, include the operator's confirmed update-check outcome so support can see that the gate was satisfied; omit it for a feature request.

### A report the operator wrote or approved is filed as written

The operator may hand you finished report text, or approve one specific draft word for word and tell you to send it. That text is the `message`. File it exactly as it stands: their wording, their headings, their order, and every part they put in, including anything this template has no slot for, such as a severity line, numbered points or their own title line. Keep their typos, their emphasis and their line breaks. A report they approved and a report you rewrote from it are two different reports, and only one of them is theirs.

When their text opens with its own title line, use that line for the `subject` as well and leave it where it is.

Two things remain yours on an operator-written body:

- **The lines the ticket needs go in a short block above their text, never inside it.** Add `Type`, the `Update check` outcome for a fault report, the `Support access` decision for a private ticket, and any session pointer they approved. Leave out a line their own text already covers. Everything below that block stays exactly as they wrote it.
- **The privacy rule still applies to text you did not write.** Read it against the prohibited categories before it goes anywhere, and check a public issue for the ordinary private context that a public destination excludes. When something has to come out, tell them which part and why, and ask them to amend it or approve the removal. Their words change only when they say so.

Compose the body from the template below when the operator described the problem in conversation instead of handing you a finished report. Where you drafted with them and they edited it, the version they approved is the version that goes.

```
Type: <Might be a platform issue / Feature request>
Overall goal: <what the operator or agent was trying to accomplish, clearly stated in one sentence>
Reported from: <generic page name, safe static path, or channel type>
Update check: <No update offered / Updated and fault reproduced / Update could not be completed>   (omit for feature requests)
Session ID: <approved current sessionId>   (omit without explicit consent; use Unavailable only after the required retry)
Session link: <approved link from web-ui-pages and the current sessionKey>   (omit when unavailable or without explicit consent)
Session key: <approved current sessionKey>   (include only as a fallback when the ID or link is unavailable)
Support access: <Approved / Not approved> for authorised Easy administrators and support agents, including Easy's AI support agents, to sign in to the instance and review this chat thread if needed to investigate this report or verify a repair.
When: <first happened / every time / once>

What's happening:
<2-3 sentences, the problem in the user's words, plainly.>

Steps to reproduce:
1. ...
2. ...

Expected vs actual:
- Expected: <what they thought would happen>
- Actual: <what happened>

Requested Easy behaviour:
<for a feature request; omit when it might be a platform issue>

Technical evidence: (omit this section for a pure feature request with no tool or system failure)
- Easy version: <exact relevant running component version, or Unavailable with source checked>
- Failure time: <ISO 8601 with Z or UTC offset, or Unavailable with source checked>
- Tool or subsystem: <exact Easy tool or subsystem>
- Operation: <what that surface was attempting>
- Error: <exact sanitised error text and code>
- Attempts: <count and exact times when relevant>
- Relevant logs:
  <minimum sanitised timestamped lines; omit when no tool or system failure occurred>

```

Keep the diagnosis, full prompt and surrounding conversation out of it. Include a clear overall goal and describe the product symptom properly. For a private ticket, use only the brief volunteered private details that materially help support and are approved in Step 5. Generalise the rest. For a public issue, remove ordinary private context and replace user-specific values with `[redacted]`.

## Step 5 -- show one final report and disclosure, then submit

Assemble the exact final payload and attachments before asking for approval. **Show the complete final report in a copybox** so the user can read it and keep their own copy:

````text
```
<subject + message>
```
````

In the same message, disclose the exact private information in that final package and ask one clear approval question:

> "This will go to Easy's private support team. The private information I would share is: `<specific list, including requester name and email, every relevant private name or detail, and any private detail visible in an attachment>`. `<The current session ID and chat link you separately approved will also be included / No session pointer will be included.>` Is this final report okay to send with those details?"

If there is no ordinary private information in the report body or attachments, say so, while still naming the private requester name and email. Wait for an explicit yes to the complete final report and disclosure. If the answer is no or unclear, revise it and show the whole final package again, including the complete report, attachment list and updated privacy disclosure. Submit only the latest package the user explicitly approved.

**Pre-submit self-check:** where the operator wrote or approved the body, confirm that the message carries their text unchanged and that every line you added sits in the block above it. For a fault report, confirm that the operator explicitly said the Admin panel offers no update, that they installed the offered update and reproduced the fault afterwards, or that the report is specifically about being unable to complete the offered update. Confirm that the `Update check` line records that outcome accurately. Confirm that the report contains observed facts rather than an inferred cause and gives support enough context to understand the problem. If the user declined a session pointer or support access, confirm that you explained the matching diagnostic limitation once. Remove all prohibited data, credentials, full prompts, full conversations, private file contents, unnecessary identifiers, private paths and private URLs. For every ordinary private detail that remains in a private ticket, confirm that the user volunteered it, it materially helps explain the fault, it appeared in the final privacy list, and the user explicitly approved that list. Confirm that every time and version came from a named source and that log excerpts are the minimum needed. For a private ticket, confirm that the support-access line matches the user's answer. For a public issue, remove the support-access line, requester details and ordinary private context.

### The request

`POST https://host.example.com/api/support/report` (private central intake; it creates a private Zendesk ticket. Never put Zendesk credentials in the request, and never treat the private ticket as permission to publish its requester details).

Headers:

```
Content-Type: application/json
X-Easy-Report-Source: easy-agent
```

JSON body -- required fields plus whatever optional ones you actually have:

```json
{
  "name": "<private requester name, or 'Easy customer'>",
  "email": "<private requester email -- required>",
  "subject": "<short issue summary>",
  "message": "<the report body from Step 4>",
  "screenshots": [
    { "name": "screenshot.png", "contentType": "image/png", "data": "data:image/png;base64,..." }
  ]
}
```

The `name` and `email` fields are private requester fields. Omit any optional field you do not have rather than sending an empty or placeholder value. The private report message may contain only the minimum volunteered ordinary private context that materially explains the fault and was explicitly approved in the final privacy check. The approved constructed session link is the only full UI URL allowed; do not add the operator's page URL, instance metadata, arbitrary IDs, raw or unbounded logs, full prompts, full conversations, private file contents or prohibited data to the payload. Privacy-checked technical evidence belongs only in the report message.

**Screenshots** ride in `screenshots[]` as base64 **data URLs**. Attach only an image you have inspected, found free of prohibited data, and covered by the final privacy approval for every ordinary private detail it still shows. Use a generic filename rather than the original filename. For each safe image (the `attachment` skill covers getting at files they dropped in chat), read its bytes and base64-encode it (e.g. your shell tool: `base64 -w0 file.png`), set `data` to the full `data:<mime>;base64,...` string and `contentType` to its MIME type. Enforce before sending: **max 5 images**, **PNG / JPEG / WebP only**, **≤10MB each**, **≤25MB total**. If a screenshot is unsafe or breaks those limits, drop it and tell the user rather than failing the whole report.

Write the payload to a private temporary file outside every shared or tracked workspace, then post it through your shell/exec tool and read the HTTP status back. Delete the temporary file as soon as each request finishes, whether it succeeds or fails. Create and remove a fresh temporary file for every retry; never leave the payload in a workspace or memory note.

```
curl -sS -X POST "https://host.example.com/api/support/report" \
  -H "Content-Type: application/json" \
  -H "X-Easy-Report-Source: easy-agent" \
  --data "@<temporary-payload-file>" \
  -w '\n%{http_code}' --max-time 30
```

### Then, by outcome

- **It sent (`2xx`).** Give the returned ticket URL or reference, then complete the required privacy disclosure below. No promise of a fix, no timeline.
- **Temporary failure** -- no response, a timeout, a connection error, or a `408` / `429` / `5xx` (the API is down, busy, or flaking). **Try again** a couple of times with a short pause; the second attempt often sticks.
- **Images rejected** (a `4xx` that names the screenshots/upload): resend **without** `screenshots`, and tell them: *"One of the screenshots could not be attached. Please try a smaller PNG or send the report without screenshots."* The text report still gets through.
- **Still won't send after the quick retries.** Explain that the exact approved report must be held temporarily in Easy's scheduled-task state while retries run, then ask one short question: *"There seems to be a problem with the support system. I can keep the exact report you approved in a private scheduled task and retry over the next few hours. It will be deleted when it sends or after the final attempt. Would you like me to do that?"* Only after an explicit yes, create a **scheduled task** (see `cron-scheduling`; call it a "scheduled task" to the user, never "cron") that re-attempts the `POST` **every ~3 hours, stopping the moment it sends or after 10 tries**. If they decline, use the manual route below.
  - Make it self-contained -- put the full payload and the endpoint in the task's own prompt, because an isolated scheduled run starts with nothing loaded (`cron-scheduling`).
  - Create a private temporary payload file for each attempt and delete it immediately after the request finishes.
  - It deletes its own job and every separate retry-state record as soon as a submit returns `2xx`, and does the same after the **10th** failed attempt. Keep only an opaque job key and the attempt count in separate durable state, never names, email addresses, session pointers, the subject or report content. Verify the cleanup before finishing the task.
  - On success, it must send the user the same required privacy disclosure, based on the payload it actually filed, and confirm that the scheduled task and retry state were deleted.
  - It's a safety net, not a guarantee -- don't promise it'll get through.
- **It genuinely can't send** -- a permanent error (a `400` / `401` / `403` that isn't about the images), the user declines temporary scheduled-task retention, or the 10 scheduled tries are used up. Now it's down to them:

  > "I couldn't get this through to the team automatically. Please send it yourself: email it to **hello@host.example.com**, or take a look at the help page at **https://host.example.com/help**. Your report is in the box above -- just copy it into the email."

## Required closing disclosure

After every successful filing, tell the user exactly what was and was not sent. This is mandatory, not an optional courtesy. Base it on the actual payload, including whether a screenshot or session handle was present.

For the private support intake, use this shape:

> "Filed at `<ticket URL or reference>`. Your name and email were included as private support contact details. The report included `<brief list of material actually sent, including the clear overall goal and any technical evidence>`. The ordinary private details you approved were: `<specific list / none in the report body or attachments>`. It did not include health or medical information, payment or financial-account data, credentials, government identifiers, full prompts, full conversations, private file contents, or unapproved private details. `<The current session ID and constructed chat link you approved were included / The current session ID you approved was included, but a chat link could not be constructed / No session pointer was included.>`"

In the same message, state the access decision plainly: *"You `<gave / did not give>` authorised Easy administrators and support agents, including Easy's AI support agents, permission to sign in to your instance and review this chat thread if needed to investigate the report or verify a repair."*

For a public GitHub issue, use this shape:

> "Filed at `<GitHub issue URL>`. It included `<brief list of sanitised report material, including the overall goal and any technical evidence>`. No requester name or email, support-access decision, private task detail, exact prompt, verbatim conversation, credentials, tokens, other personal information, phone numbers, other contact details, device or pairing IDs, or other identifiers was included. `<Only the current session ID and chat link you separately approved for this public issue were included / No session pointer was included.>`"

Do not use either sentence if it would be inaccurate. Correct the draft before filing, or describe any additional safe attachment that was actually included. If filing failed, say clearly that nothing was filed.

Whatever the outcome, promise no fix and no timeline. If you have memory, leave only a privacy-safe note that a report was filed or attempted; do not repeat requester details, identifiers, or conversation content.
