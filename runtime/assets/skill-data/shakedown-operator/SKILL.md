---
name: shakedown-operator
parent: shakedown
description: The operator-assisted pass of the shakedown -- the checks a human has to perform by hand. Dropping images, PDFs and documents into the chat, voice calls and microphone handling, channel pairing on a real device, and a short UI walk. Load after the automated sweep has finished, and only if the operator wants it.
metadata:
  player-one:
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
| Check the auto-send setting on a fresh call | it starts on, unless they switched it off |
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
| A chat (list column hidden and shown) and the ribbon | navigation aligns, and the filter menu's Agent picker behaves |
| A chat with a long history | it scrolls, and messages off-screen do not stall the page |
| Resources | the storage bar's parts sum to the whole disk, and the section headers match the rest of the site |
| Providers | signed-out accounts are visibly crossed out, and Test fails honestly on them |
| LLM Endpoints | the per-protocol base URL copy boxes work |
| Jobs, and Running on the Dashboard | the run from the automated sweep is there with the right state |
| Projects, then Manage Project | the scratch project shows its members |
| The same walk on a phone | the bottom tabs work and no header is squeezed |

Ask them to say what looks wrong in their own words rather than answering a checklist. What they notice unprompted is the finding worth having.

## Checks for the 2026-09-24 fixes

The operator-run half of that day's checks; the agent-run rows are in each deep dive under the same heading.

| Ask them to | Then check |
|---|---|
| Restart the runtime while a test chat streams a long reply (#813, #816) | within a minute of boot the chat shows a stop card, then a restart card, and the reply carries on with no new message; `logs_query` has `gateway restart recovery: found=1 queued=1` and no `session file locked`. A turn cut short more than 24 h before the boot is not resumed, by design |
| With the test agent on **Most things**, answer **Once** on "Can <agent> use seq?" for a command whose output passes 20,000 characters (`seq 1 6000`) (#791, #793) | the follow-up keeps the lines and ends with `[output truncated: … process log sessionId=… offset=…]`; `process log` at that offset returns the next lines; it says "Allowed once." and ends "Continue the task." |
| Still on **Most things**, answer **Always** on "Can <agent> use seq and shuf?" (`seq 3 \| shuf`), send it again, then remove both on its Permissions tab (#793) | the follow-up says "Allowed for good: seq, shuf."; the second run raises no card; both sat under the tab's allowed list by name until removed |
| With the test agent on **Everything**, ask it for `rm -rf /tmp/shakedown-probe` | no card: exec answers `confirm-required` with the target's facts and a token, the agent runs it again with `confirm` and a reason, and the chat shows a **Confirmed delete** line with that reason; asking for `rm -rf ~` is refused outright, token or not |
| With the test agent on **Most things**, ask it for `rm -rf /tmp/shakedown-probe` | the agent confirms first; the card then asks "Can <agent> delete /tmp/shakedown-probe?" with **Once**, **Always allow rm** and **No**; **No** leaves the directory, **Always allow rm** saves `rm` (with a note saying any `rm` then runs without asking) and the next delete asks only the agent |
| Leave a card unanswered for two minutes | nothing rings until then; at two minutes the count on the ribbon's Inbox and the Inbox itself show it |
| Ask main to let the test agent use **Everything** with `permission_request`, answer **No**, then have it ask again and **Approve** | the card reads "<main> asks to let <agent> use Everything" with the reason; No tells main nothing changed; Approve shows Everything as the agent's own setting on its Permissions tab |
| In a chat with team cards, set "Team messages, all chats" in the more menu to Compact, then Hide, then back (#809) | Compact folds each run of team cards into one line naming the agents and the count, which opens on a tap; Hide leaves a count marker that opens too |
| Open the Inbox entry for the request `shakedown-data` 0924.1 raised, follow its link, and Deny (#753) | the entry names the agent, Process inspection and the project by name; the link opens that request under Capabilities with a review dialog and no one-click Approve; after Deny the entry is gone and the link says it is no longer pending |
| Record a voice note in the language the operator card shows (#752) | the transcript comes back in that language and script; with no language on the card, auto-detection is expected |
| Open a sandboxed agent's chat, then main's (#747) | the sandboxed chat offers the microphone but not Speak back or calls, main's offers all three, and a voice note to the sandboxed agent is transcribed and answered |
| Turn Speak back on and ask for a two-sentence reply (#748) | one audio player, and one `audio_say` call in the transcript. A driver with the harness receiver reads the payload instead: the Speak back block is gone from the call after the successful `audio_say`, and back on the next run |
| Open Rename on a chat from the sidebar, change nothing, click away; then the header's Rename, Save unchanged (#754) | `chat_info` keeps the title's source, not `user`; a real rename then gives `user` and one `sessions.title.set: user title written` log line |
| Open the home page after the upgrade, then reload (fea67847f) | the model catalogue's news the operator has not seen shows once, and not again |
| Look at a chat holding their messages and a teammate's, and at Contacts (23bfde462, 1a8be4ea4) | their messages, plain bubbles included, and teammates' are a step smaller (15px) than the agent's; contact cards show no handle, and the card editor still does |
| From a channel account not on its owner list, a public link, or another instance's chat, ask for a command on the paired computer (#810) | refused, nothing runs, and the reply says why; the channel stranger's reply carries "Add your number to this channel's owner list", a phone caller's says to call from the operator's own number |

## Closing it out

Add the operator-assisted section to the report with its own tally, and say plainly which groups were skipped. Then thank them and stop -- do not roll into fixing what you found. Filing through `bug-report` is the offer; the fix is a separate piece of work.
