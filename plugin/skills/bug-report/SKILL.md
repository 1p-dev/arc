---
name: bug-report
description: Capture a clear, brief problem report from a user and submit it to the Easy support system (POST https://host.example.com/api/support/report -> Zendesk), without diagnosing or promising a fix. Use when the user has a serious problem or platform issue that needs a human -- something badly broken, or something troubleshooting can't fix. The client supplies their name and email; you gather what you can actually see (the page from the site-context marker, the chat pointer), collect screenshots, write a short report, show it to them in a copybox, and submit it -- retrying transient failures, scheduling a resend (up to 10 tries) if it stays down, and falling back to email (hello@host.example.com) / the help page if it genuinely can't send.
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

## The four rules (these are the whole point)

1. **Don't diagnose what you can't see.** You do not have the source code. State the symptom in the user's words and the facts you can actually observe. Never invent a cause, a file, a line, or a mechanism. A precise symptom with no theory is worth more than a confident wrong theory.
2. **Ground every claim.** Only write what you can verify: what the user told you, what is on their page (the site-context marker), or what your tools return. No assumptions dressed up as facts.
3. **Promise nothing.** No "this will be fixed", no timeline. The most you say is "I've sent this to the team".
4. **Keep it brief.** Support know their job; they need a precise starting point, not an essay. Leave out sections that don't apply rather than padding them.

## What you can and can't see

You run **server-side**. You are not in the user's browser: there is **no `window.location`, no current URL, no DOM, no screen** you can read. So:

- The **page** the user is on comes from the **site-context marker** on their webchat message (`path`, `markers` -- see `ui-assistant`), not from any browser API. That `path` is root-relative (e.g. `/settings/models`); you don't have the full `https://...` URL. If there's no marker, or you need the real address, **ask the user to copy it from their browser bar**.
- The **client's name and email** are not yours to look up -- **the user supplies them** (you ask).
- The **instance** -- call **`env_info`** (a safe, non-secret debug tool) for the **public URL** (which identifies the tenant -- that's what support needs), plus `instanceDomain` / `instanceId` / `instancePlan` when the host sets them. There is **no `agencyId` / `userId`** on the tenant side; omit them. Never fabricate any of this.

Fill the report from what you can genuinely see (or what the user gives you). An empty field is fine; a made-up one is not.

## Step 1 -- understand what they see, and where (the make-or-break)

The test for "have I asked enough?" isn't a question count -- it's understanding. **Could someone who is not looking at their screen picture exactly what the user sees, and where, from what you have?** If yes, stop. If not, you don't understand it yet -- ask one more.

Why this takes care: people describe a problem assuming you see what they see. They say "it's broken" or "the button doesn't work" and forget to mention which button, on which screen, or what it actually did. They aren't being unhelpful -- they just forget you're not in it with them. Closing that gap is your job, and it's the whole value of the report.

Two things must end up unambiguous:

- **What they're seeing** -- the actual thing on screen: the exact wording of any message or error, which element, what it does or shows instead of what they expected.
- **Where they are** -- the page or screen, and which part of it.

Keep it light -- we don't need to ask much, just enough to be clear. Don't interrogate, and never ask for what you can already see (on webchat the page is in the site-context marker -- read it, don't re-ask). Two moves close the gap with the fewest questions:

- Ask them to **describe what's on the screen right now**, or to **read the exact words** of any message back to you.
- Get a **screenshot** -- a picture usually pins down both "what" and "where" in one go (Step 3 covers how).

Then reflect your understanding back in one plain line ("So on the Settings page, clicking Save does nothing at all -- no message, nothing moves -- is that right?") and let them correct it. Their words, confirmed, are the heart of the report.

## Step 2 -- gather the pieces

- **Name and email -- the user supplies these.** Ask with `user_prompt` (a name field and an email field). These become the report's `name` and `email`, and the support ticket's requester -- so it must be *their* name and email, never Easy/support/system.
  - If they give no name, use **"Easy customer"**.
  - **Email is required.** If they won't or can't give one, do **not** submit -- there's nowhere for the team to reply. Tell them: *"I can't send this without an email for the team to get back to you on. You can email it yourself to **hello@host.example.com**, or see **https://host.example.com/help**."*
- **The page where it happened.** From the site-context marker's `path` (root-relative) -- or **ask the user to paste their browser address** if there's no marker. Join it with the public URL from `env_info` for a full `errorUrl` / `currentUrl`. On Telegram, voice or email there is no page -- record the channel in the message instead.
- **The chat pointer.** Call **`chat_info`** for this conversation's session id + channel, and put it in the report body -- that's how support opens the exact chat.
- **The instance.** Call **`env_info`** for the public URL + `instanceDomain` / `instanceId` / `instancePlan` (safe, no secrets). The public URL identifies the tenant; the rest come through only when the host sets them. Omit `agencyId` / `userId` -- there's no source for them. (Load these first if needed: `tools_load chat_info`, `tools_load env_info`, or the `job-debug` toolset.)
- **Any IDs** the user names or you can see (job id, workspace id, order ref) -- copy them verbatim into the body.
- **Screenshots.** Ask for one or two showing the problem -- a picture settles what they're seeing faster than any number of questions. They take them and paste them into this chat; you encode them for the payload (Step 3 + Step 5).

## Step 3 -- help them screenshot

Give them the line for their device, then tell them to drop the image into this chat. If you don't know which device they're on, ask ("Are you on a Windows PC, a Mac, or a phone?").

- **Windows:** press **Windows + Shift + S**, then drag a box around the problem. The shot copies to your clipboard.
- **Mac:** press **Cmd + Shift + 4**, then drag a box around the problem. It saves to your desktop (hold **Control** as well to copy it instead).
- **iPhone:** press the **side button and volume-up** together (older models: side/top button + home button).
- **Android:** press **power and volume-down** together.

Then, to attach: **paste it into the chat** (Ctrl+V on Windows, Cmd+V on Mac), **drag the image in**, or use the **attach button**. Prefer **PNG**.

## Step 4 -- write the subject and message

Two fields for the ticket:

- **`subject`** -- one short plain-language line ("Save button does nothing on the Settings page").
- **`message`** -- the report itself, in the user's words. Fill only the parts you have; a "this button looks wrong" report may have no reproduction steps and that's fine.

```
Reported from: <page path, or channel e.g. WhatsApp>
Chat: session <sessionId> on <channel>   (so support can open this exact conversation)
When: <first happened / every time / once>

What's happening:
<2-3 sentences, the problem in the user's words, plainly.>

Steps to reproduce:
1. ...
2. ...

Expected vs actual:
- Expected: <what they thought would happen>
- Actual: <what happened>

IDs / references: <job id, workspace id, order ref... or none>
```

Keep the diagnosis out of it -- describe what happens, not why you think it happens.

## Step 5 -- show it, then submit

**Show the user their report in a copybox first** -- a fenced code block they can copy in one tap -- so they keep their own copy whatever happens next:

````text
```
<subject + message>
```
````

Then submit it.

### The request

`POST https://host.example.com/api/support/report` (central intake; it accepts public reports and creates the Zendesk ticket -- never put Zendesk credentials in the request).

Headers:

```
Content-Type: application/json
X-Easy-Report-Source: easy-agent
```

JSON body -- required fields plus whatever optional ones you actually have:

```json
{
  "name": "<client name, or 'Easy customer'>",
  "email": "<client email -- required>",
  "subject": "<short issue summary>",
  "message": "<the report body from Step 4>",
  "debugPermission": true,
  "errorUrl": "<public URL + the marker path, or the address the user pasted>",
  "currentUrl": "<same, if that's where they still are>",
  "instanceDomain": "<from env_info>",
  "instanceId": "<from env_info, if the host set it>",
  "instancePlan": "<from env_info, if set>",
  "screenshots": [
    { "name": "error.png", "contentType": "image/png", "data": "data:image/png;base64,..." }
  ]
}
```

Omit any optional field you don't have rather than sending an empty/placeholder value. Set `debugPermission: true` when you're including the page/instance fields.

**Screenshots** ride in `screenshots[]` as base64 **data URLs**. For each image the user pasted (the `attachment` skill covers getting at files they dropped in chat): read its bytes and base64-encode it (e.g. your shell tool: `base64 -w0 file.png`), set `data` to the full `data:<mime>;base64,...` string, `name` to the original filename, `contentType` to its MIME type. Enforce before sending: **max 5 images**, **PNG / JPEG / WebP only**, **≤10MB each**, **≤25MB total**. If a screenshot breaks those limits, drop it and tell the user, rather than failing the whole report.

Build the payload as a file and post it through your shell/exec tool, reading the HTTP status back:

```
curl -sS -X POST "https://host.example.com/api/support/report" \
  -H "Content-Type: application/json" \
  -H "X-Easy-Report-Source: easy-agent" \
  --data @report.json \
  -w '\n%{http_code}' --max-time 30
```

### Then, by outcome

- **It sent (`2xx`).** Tell them plainly it's gone to the team. No promise of a fix, no timeline.
- **Temporary failure** -- no response, a timeout, a connection error, or a `408` / `429` / `5xx` (the API is down, busy, or flaking). **Try again** a couple of times with a short pause; the second attempt often sticks.
- **Images rejected** (a `4xx` that names the screenshots/upload): resend **without** `screenshots`, and tell them: *"One of the screenshots could not be attached. Please try a smaller PNG or send the report without screenshots."* The text report still gets through.
- **Still won't send after the quick retries.** Tell them, plainly: *"there seems to be a problem with the support system, so I've set it to resend itself automatically over the next few hours."* Then create a **scheduled task** (see `cron-scheduling`; call it a "scheduled task" to the user, never "cron") that re-attempts the `POST` **every ~3 hours, stopping the moment it sends or after 10 tries**:
  - Make it self-contained -- put the full payload and the endpoint in the task's own prompt, because an isolated scheduled run starts with nothing loaded (`cron-scheduling`).
  - It deletes its own job as soon as a submit returns `2xx`, and deletes it after the **10th** failed attempt -- keep the count somewhere durable it can re-read (e.g. a small workspace note keyed to this report), since each run is a fresh session.
  - It's a safety net, not a guarantee -- don't promise it'll get through.
- **It genuinely can't send** -- a permanent error (a `400` / `401` / `403` that isn't about the images), or the 10 scheduled tries are used up. Now it's down to them:

  > "I couldn't get this through to the team automatically. Please send it yourself: email it to **hello@host.example.com**, or take a look at the help page at **https://host.example.com/help**. Your report is in the box above -- just copy it into the email."

Whatever the outcome, no fix promised and no timeline. If you have memory, leave a short note that you filed (or tried to file) a report for this chat, so a later session knows it exists.
