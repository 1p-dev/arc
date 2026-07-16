---
name: bug-report
description: Capture a clear, brief problem report and submit it to the private Easy support intake (POST https://host.example.com/api/support/report -> Zendesk), without diagnosing or promising a fix. Use when a serious platform problem needs a human. Keep the user's name and email only in the private requester fields; redact the report body and every public issue. The only allowed identifier is a session URL, sessionKey, or sessionId that the user explicitly approved for that destination. Ask separately for explicit permission before authorised Easy administrators or support agents, including AI agents, sign in to the user's instance or review the thread. Show the report before sending, retry transient failures, and always say exactly what was and was not included after filing.
metadata:
  openclaw:
    emoji: "\U0001F41E"
    always: false
disable-model-invocation: true
---

# Capturing a bug report

When a problem needs a **human** -- the support team or a developer -- your job is to capture **one clear, brief report** and submit it. You are not diagnosing it and you are not promising a fix.

The report stands or falls on one thing: that you understood **exactly what the user is seeing, and where** -- clearly enough that someone who can't see their screen could picture it. Everything else is packaging. If it's fuzzy to you, it'll be fuzzy to support.

This is the report-only path. If the symptom is something you can safely fix or rule out yourself (cache, reconnect, a known fault with a repair tool), that is the `troubleshooting` skill, not this one. Come here when it needs to go to a person.

## Hard privacy rule

Apply this rule to the subject, report body, attachments, and any issue made from the report:

- **Never include personal or sensitive information:** no names, email addresses, phone numbers, contact details, device or pairing IDs, other user or tenant identifiers, or the content or topic of the user's surrounding conversation. Describe only the product symptom needed for the report, with user-specific values redacted.
- **The only allowed identifier is a session URL, `sessionKey`, or `sessionId`, and it is optional.** Include one only after the user explicitly confirms it for that specific destination. Sharing it in chat, or approving it for private support, is not consent to publish it elsewhere.
- **Instance and thread access requires separate, explicit permission.** Consent to include a session handle does not authorise Easy administrators or support agents, including AI agents, to sign in to the user's instance or inspect the thread. Ask the support-access question below separately, treat anything short of a clear yes as no permission, and record the decision only in the private support ticket. Never publish it.
- **Name and email have one narrow exception:** the private support intake requires them as requester fields so the team can reply. Keep them out of the subject, message, screenshots, logs, and every public destination.
- **A public GitHub issue is redacted by default.** Never copy the requester block or raw support ticket into it. Start a fresh, sanitised draft. Include a session handle only after telling the user the issue is public and receiving explicit consent.
- Inspect screenshots and filenames before attaching them. If they expose any forbidden information or conversation content, omit them or ask for a cropped and redacted replacement.

## The four rules (these are the whole point)

1. **Don't diagnose what you can't see.** You do not have the source code. State the symptom in the user's words and the facts you can actually observe. Never invent a cause, a file, a line, or a mechanism. A precise symptom with no theory is worth more than a confident wrong theory.
2. **Ground every claim.** Only write what you can verify: what the user told you, what is on their page (the site-context marker), or what your tools return. No assumptions dressed up as facts.
3. **Promise nothing.** No "this will be fixed", no timeline. The most you say is "I've sent this to the team".
4. **Keep it brief.** Support know their job; they need a precise starting point, not an essay. Leave out sections that don't apply rather than padding them.

## What you can and can't see

You run **server-side**. You are not in the user's browser: there is **no `window.location`, no current URL, no DOM, no screen** you can read. So:

- The **page** the user is on comes from the **site-context marker** on their webchat message (`path`, `markers` -- see `ui-assistant`), not from any browser API. Use a generic page name or a static root-relative path only. Strip query strings, fragments, dynamic IDs, and account-specific values. If there is no safe marker, ask which screen they are on, not for their full browser address.
- The **client's name and email** are not yours to look up. The user supplies them for the private requester fields only.
- The **session handle** comes from `chat_info`, but call it and include the handle only after the user has explicitly approved including it in this destination.
- Do not collect or include instance, tenant, account, job, workspace, order, device, or pairing identifiers. Do not call `env_info` for a report.

Fill the report from what you can genuinely see (or what the user gives you). An empty field is fine; a made-up one is not.

## Step 1 -- understand what they see, and where (the make-or-break)

The test for "have I asked enough?" isn't a question count -- it's understanding. **Could someone who is not looking at their screen picture exactly what the user sees, and where, from what you have?** If yes, stop. If not, you don't understand it yet -- ask one more.

Why this takes care: people describe a problem assuming you see what they see. They say "it's broken" or "the button doesn't work" and forget to mention which button, on which screen, or what it actually did. They aren't being unhelpful -- they just forget you're not in it with them. Closing that gap is your job, and it's the whole value of the report.

Two things must end up unambiguous:

- **What they're seeing** -- the actual thing on screen: the exact wording of any message or error, which element, what it does or shows instead of what they expected.
- **Where they are** -- the page or screen, and which part of it.

Keep it light -- we don't need to ask much, just enough to be clear. Don't interrogate, and never ask for what you can already see (on webchat the page is in the site-context marker -- read it, don't re-ask). Two moves close the gap with the fewest questions:

- Ask them to **describe what's on the screen right now**, or to **read the exact words** of any message back to you. Redact names, contact details, identifiers, and conversation text before any wording enters the report.
- Get a **screenshot** -- a picture usually pins down both "what" and "where" in one go (Step 3 covers how).

Then reflect your understanding back in one plain line ("So on the Settings page, clicking Save does nothing at all -- no message, nothing moves -- is that right?") and let them correct it. Their words, confirmed, are the heart of the report.

## Step 2 -- gather the pieces

- **Name and email -- the user supplies these.** Ask with `user_prompt` (a name field and an email field). These become only the private support ticket's requester fields, so they must be *their* details, never Easy/support/system. Never copy them into the subject, message, screenshot, or public issue.
  - If they give no name, use **"Easy customer"**.
  - **Email is required.** If they won't or can't give one, do **not** submit -- there's nowhere for the team to reply. Tell them: *"I can't send this without an email for the team to get back to you on. You can email it yourself to **hello@host.example.com**, or see **https://host.example.com/help**."*
- **The page where it happened.** Use the marker's safe static path or a generic screen name. Remove query strings, fragments, IDs, and account-specific values. On Telegram, voice or email, record only the channel type.
- **The optional chat pointer.** Ask: *"May I include this chat's session ID in the private support ticket so support can open it? It is optional."* Only after an explicit yes, call `chat_info` and include the returned session URL, `sessionKey`, or `sessionId`. For a public GitHub issue, ask again and state that anyone can read the issue. Silence or earlier private-ticket consent means omit it.
- **Support-access permission (always ask; approval is optional).** Ask this separately from the session-pointer question: *"Do you give authorised Easy administrators and support agents, including Easy's AI support agents, permission to sign in to your Easy instance and review this chat thread if needed to understand the problem or verify a repair? This is optional; I can still submit the report if you say no."* Record `Approved` only after a clear yes; otherwise record `Not approved`. This permission is limited to investigating this report and verifying a repair. It does not authorise unrelated access or changes. Put the decision in the private support ticket only; omit it from every public issue.
- **Screenshots.** Ask only for a cropped, redacted screenshot. Inspect it before sending and exclude it if it contains names, contact details, identifiers, or conversation content.

## Step 3 -- help them screenshot

First tell them to crop or obscure names, contact details, identifiers, and conversation content. Then give them the line for their device and tell them to drop the image into this chat. If you don't know which device they're on, ask ("Are you on a Windows PC, a Mac, or a phone?").

- **Windows:** press **Windows + Shift + S**, then drag a box around the problem. The shot copies to your clipboard.
- **Mac:** press **Cmd + Shift + 4**, then drag a box around the problem. It saves to your desktop (hold **Control** as well to copy it instead).
- **iPhone:** press the **side button and volume-up** together (older models: side/top button + home button).
- **Android:** press **power and volume-down** together.

Then, to attach: **paste it into the chat** (Ctrl+V on Windows, Cmd+V on Mac), **drag the image in**, or use the **attach button**. Prefer **PNG**.

## Step 4 -- write the subject and message

Two fields for the ticket:

- **`subject`** -- one short plain-language line ("Save button does nothing on the Settings page").
- **`message`** -- the report itself, in the user's words. Fill only the parts you have; a "this button looks wrong" report may have no reproduction steps and that's fine.

For a private support ticket, always include the support-access decision. Omit it from every public issue.

```
Reported from: <generic page name, safe static path, or channel type>
Session: <approved session URL, sessionKey, or sessionId>   (omit this line without explicit consent)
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

```

Keep the diagnosis and surrounding conversation out of it. Describe only the product symptom and replace user-specific values with `[redacted]`.

## Step 5 -- show it, then submit

**Show the user their report in a copybox first** -- a fenced code block they can copy in one tap -- so they keep their own copy whatever happens next:

````text
```
<subject + message>
```
````

Then submit it.

**Pre-submit self-check:** scan the drafted subject, body, and attachments for names, email addresses, phone numbers, contact details, device or pairing IDs, other identifiers, and conversation text or topic; if any are present, remove them before sending, especially to a public destination. For a private ticket, confirm that the support-access line matches the user's answer. For a public issue, remove the support-access line.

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

The `name` and `email` fields are the private-requester exception. Omit any optional field you do not have rather than sending an empty or placeholder value. Do not add page URLs, instance metadata, arbitrary IDs, logs, or conversation content to the payload.

**Screenshots** ride in `screenshots[]` as base64 **data URLs**. Attach only an image you have inspected and found free of forbidden information. Use a generic filename rather than the original filename. For each safe image (the `attachment` skill covers getting at files they dropped in chat), read its bytes and base64-encode it (e.g. your shell tool: `base64 -w0 file.png`), set `data` to the full `data:<mime>;base64,...` string and `contentType` to its MIME type. Enforce before sending: **max 5 images**, **PNG / JPEG / WebP only**, **≤10MB each**, **≤25MB total**. If a screenshot is unsafe or breaks those limits, drop it and tell the user rather than failing the whole report.

Build the payload as a file and post it through your shell/exec tool, reading the HTTP status back:

```
curl -sS -X POST "https://host.example.com/api/support/report" \
  -H "Content-Type: application/json" \
  -H "X-Easy-Report-Source: easy-agent" \
  --data @report.json \
  -w '\n%{http_code}' --max-time 30
```

### Then, by outcome

- **It sent (`2xx`).** Give the returned ticket URL or reference, then complete the required privacy disclosure below. No promise of a fix, no timeline.
- **Temporary failure** -- no response, a timeout, a connection error, or a `408` / `429` / `5xx` (the API is down, busy, or flaking). **Try again** a couple of times with a short pause; the second attempt often sticks.
- **Images rejected** (a `4xx` that names the screenshots/upload): resend **without** `screenshots`, and tell them: *"One of the screenshots could not be attached. Please try a smaller PNG or send the report without screenshots."* The text report still gets through.
- **Still won't send after the quick retries.** Tell them, plainly: *"there seems to be a problem with the support system, so I've set it to resend itself automatically over the next few hours."* Then create a **scheduled task** (see `cron-scheduling`; call it a "scheduled task" to the user, never "cron") that re-attempts the `POST` **every ~3 hours, stopping the moment it sends or after 10 tries**:
  - Make it self-contained -- put the full payload and the endpoint in the task's own prompt, because an isolated scheduled run starts with nothing loaded (`cron-scheduling`).
  - It deletes its own job as soon as a submit returns `2xx`, and deletes it after the **10th** failed attempt -- keep the count somewhere durable it can re-read (e.g. a small workspace note keyed to this report), since each run is a fresh session.
  - On success, it must send the user the same required privacy disclosure, based on the payload it actually filed.
  - It's a safety net, not a guarantee -- don't promise it'll get through.
- **It genuinely can't send** -- a permanent error (a `400` / `401` / `403` that isn't about the images), or the 10 scheduled tries are used up. Now it's down to them:

  > "I couldn't get this through to the team automatically. Please send it yourself: email it to **hello@host.example.com**, or take a look at the help page at **https://host.example.com/help**. Your report is in the box above -- just copy it into the email."

## Required closing disclosure

After every successful filing, tell the user exactly what was and was not sent. This is mandatory, not an optional courtesy. Base it on the actual payload, including whether a screenshot or session handle was present.

For the private support intake, use this shape:

> "Filed at `<ticket URL or reference>`. Your name and email were included only as private support contact details. The report included `<brief list of safe material actually sent>`. No personal information, phone numbers, other contact details, device or pairing IDs, other identifiers, or conversation content or topic was included in the report body. `<Only the session ID you approved was included / No session ID was included.>`"

In the same message, state the access decision plainly: *"You `<gave / did not give>` authorised Easy administrators and support agents, including Easy's AI support agents, permission to sign in to your instance and review this chat thread if needed to investigate the report or verify a repair."*

For a public GitHub issue, use this shape:

> "Filed at `<GitHub issue URL>`. No requester name or email, support-access decision, other personal information, phone numbers, other contact details, device or pairing IDs, other identifiers, or conversation content or topic was included. `<Only the session ID you approved was included / No session ID was included.>`"

Do not use either sentence if it would be inaccurate. Correct the draft before filing, or describe any additional safe attachment that was actually included. If filing failed, say clearly that nothing was filed.

Whatever the outcome, promise no fix and no timeline. If you have memory, leave only a privacy-safe note that a report was filed or attempted; do not repeat requester details, identifiers, or conversation content.
