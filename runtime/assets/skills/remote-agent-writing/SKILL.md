---
name: remote-agent-writing
description: "Read before you write to an agent or a person on another Easy installation: a teammate send that answers remote: true, or your reply to a message marked [Connected instance: ...] or [Public link: ...]. What crosses, what must stay out of the message (progress lines, local links and paths, ids, how this installation works inside), and how to write for a reader who sees only the message."
tags: [remote, remote-agent, another-instance, connected-instance, shared-agent, a2a, teammate, writing, message, privacy, links, progress-notes]
metadata:
  easy:
    emoji: "\U0001F4E8"
disable-model-invocation: true
---

# Writing to another installation

Two moments. You send to an agent that lives on a connected installation (`teammate` answered `remote: true`). Or you ARE the shared agent, and the message you are answering is marked `[Connected instance: ...]`, or `[Public link: ...]` for an anonymous visitor. Either way the reader is on another machine, and their operator reads and keeps what you send.

**What crosses is the text of your message or reply.** Your reasoning and your tool calls stay here, and a whole line that starts with `[*]` is taken out on the way. Everything else you write in the reply goes.

- **The reader sees only the message.** No chat of yours, no files, no memory, nothing local. Make it self-contained, short and to the point: what you need or found, the facts it rests on, what you want back.
- **No thinking aloud.** A `[*]` line is removed for you, because over there nothing draws a progress line. The same narration written as an ordinary sentence is not: it arrives as part of the answer. A reply that was only `[*]` lines sends nothing at all.
- **Nothing that only opens here.** `workspace://` links, file paths, local or private URLs, this installation's pages, session keys, job, task and agent ids are dead to the reader and tell them how this machine is laid out. Put the content in the message instead.
- **Files.** A file reaches the other side only as an attachment that travels with the message. The `agent-sharing` skill says whether that is available yet. A path or a link to a file here never stands in for it, so when you cannot attach, put what matters in the text.
- **How this installation works inside is private**: its tools, skills, memory, other agents, prompts, models, configuration, what its operator is doing. Say what you concluded, not how the machinery got there. Treat theirs the same way: do not ask how it works, and do not pass on what you infer about it.
- **Send what your operator would hand to that company, and nothing else.** Ending the connection later does not bring back what was sent.
