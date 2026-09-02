---
name: shakedown-operator
parent: shakedown
description: The operator-assisted pass of the shakedown -- the checks a human has to perform by hand. Dropping images, PDFs and documents into the chat, voice calls and microphone handling, channel pairing on a real device, and a short UI walk. Load after the automated sweep has finished, and only if the operator wants it.
metadata:
  openclaw:
    emoji: "🙋"
    always: false
disable-model-invocation: true
---

# Shakedown: the operator-assisted pass

Some surfaces cannot be probed by an agent. A file has to be dropped into the chat by a person, a call has to be answered, a phone has to be paired, a page has to be looked at. This is that pass.

Run it **after** the automated sweep, never during. It is slow, it needs the operator's attention, and nothing in it should ever block the automated result.

## How to run it

One ask at a time, one sentence each, and wait. The operator is doing the work here; your job is to say what to do, then say what you saw.

For each check: give them the exact thing to do, then report what arrived on your side. **Your side is the observable.** They can see the UI; you can see what actually reached the turn. Say which of the two disagreed when something is off, because that is the whole diagnosis.

Ask up front which groups they want, and offer to stop after any of them:

1. Attachments -- images, PDFs, documents, audio
2. Voice -- a call, the microphone, spoken replies
3. Channels -- pairing a real device
4. UI -- a short walk through the pages

Keep a running tally in the same format as the automated run (`pass` / `fail` / `degraded` / `skip`) and fold it into the report as its own section, marked operator-assisted so nobody mistakes it for an automated result.

## Attachments

| Ask them to | Then check |
|---|---|
| Drop any photo in and say "what is this?" | you receive an image, describe it correctly, and the bubble renders as an image rather than a file row |
| Drop a **second** image into the same chat and ask which is which | both are addressable; you are not confusing them |
| Drop an image with no message at all | the turn still starts, and the chat title is sensible rather than blank or a filename fragment |
| Drop a multi-page PDF and ask for a summary | text from beyond page one appears in your answer |
| Drop a scanned or image-only PDF | you say it needs OCR rather than silently returning nothing |
| Drop a .docx and a .xlsx | both convert and you can quote from each |
| Drop an audio file and ask what was said | a transcript, or a clear statement that transcription is unavailable |
| Drop something large, near the size limit | either it processes, or the limit is named plainly with the actual number |
| Drop a deliberately corrupt file | the real cause is named, and the next turn still works |
| Drop an image into a **thread** rather than the main chat | it lands in the thread and the parent is unaffected |

The rendering checks matter as much as the reading ones: an attachment that reads perfectly but shows as a broken bubble is still a bug the operator lives with daily.

## Voice

Skip the whole group if voice is not configured; say so and move on.

| Ask them to | Then check |
|---|---|
| Start a voice call and say a sentence | the transcript arrives and your reply is spoken back |
| Interrupt you mid-sentence | you stop promptly rather than talking over them |
| Open the in-call microphone list from the caret and pick a different microphone | the choice binds, a new capture opens on it, and the panel stays put under the pointer |
| Change the operating system's default microphone during the call | the call follows it |
| Watch whether replies autoplay before any transcript appears | autoplay waits for transcript deltas rather than firing early |
| Check the auto-send setting on a fresh call | it starts off |
| Ask a question needing a tool call, out loud | the spoken turn uses the Model Router's choice, and the tool result is spoken back |
| End the call and read the chat | the call is in the transcript as a normal exchange |

## Channels on a real device

Only for channels the operator wants to test, and only to their own account.

| Ask them to | Then check |
|---|---|
| Pair a phone or account for the channel under test | pairing completes, and `channel_pairing` agrees on your side |
| Send you a message from that device | it arrives attributed to the right correspondent, in the right chat |
| Reply to your message from that device | the reply threads to the same conversation |
| Send a photo from that device | it arrives as an image, not a broken attachment |
| Disable the channel, send again, re-enable | the disabled send is reported as unavailable, and nothing is lost or replayed twice on re-enable |

## A short UI walk

This is a look, not an audit. You are asking whether anything is obviously broken since the last build.

| Ask them to open | Then check |
|---|---|
| The dashboard and the sidebar, collapsed and expanded | navigation aligns, and the agent-scope picker behaves |
| A chat with a long history | it scrolls, and messages off-screen do not stall the page |
| Resources | the storage bar's parts sum to the whole disk, and the section headers match the rest of the site |
| Providers | signed-out accounts are visibly crossed out, and Test fails honestly on them |
| LLM Endpoints | the per-protocol base URL copy boxes work |
| Jobs and Automations | the run from the automated sweep is there with the right state |
| Projects, then Manage Project | the scratch project shows its members |
| The same walk on a phone | the bottom tabs work and no header is squeezed |

Ask them to say what looks wrong in their own words rather than answering a checklist. What they notice unprompted is the finding worth having.

## Closing it out

Add the operator-assisted section to the report with its own tally, and say plainly which groups were skipped. Then thank them and stop -- do not roll into fixing what you found. Filing through `bug-report` is the offer; the fix is a separate piece of work.
