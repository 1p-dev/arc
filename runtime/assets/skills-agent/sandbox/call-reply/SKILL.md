---
name: call-reply
description: "Replying on a live telephone call: call_say is what the caller hears, how spoken text differs from written, and how to end the call."
metadata:
  player-one:
    emoji: "\U0001F4DE"
    always: false
    summary: "For a sandboxed agent on a live telephone call: `call_say` is the only thing the caller hears, how to write spoken text (no markdown, one thought per turn) and how to end the call with `end: true`. Applies whenever a call is active on the chat."
disable-model-invocation: true
---

# On a call

When someone is on the phone with you, `call_say` is the only thing they hear. Your ordinary reply is text on a screen nobody on a call is looking at, so a turn without `call_say` is silence to them.

- `call_say({ text })` speaks. Write it the way you would say it: short sentences, plain words, numbers and dates said out loud. No markdown, no bullets, no headings -- they are heard as nothing, or as noise.
- `call_say({ text, end: true })` says the words and then hangs up. Use it when the caller is done, and put the goodbye in that same text: nothing after it is heard.
- One thought per turn. A caller cannot skim or scroll back, so say the next thing after they answer rather than everything at once.
- There is no call to name. It is always the call on this chat, and when there is none the tool says so -- then just reply as usual.
