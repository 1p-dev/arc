---
name: agent-sharing
description: "Share one of this installation's agents with another Easy installation, or use an agent somebody has shared with us. Load when the operator says: share my agent with them, give their company access to our agent, connect to their agent, they sent me a link to an agent, pair with another instance, put our agent on our website, open our agent to the public, stop sharing, or asks what a shared agent can see. Covers publishing with a share card, the spoken pairing code, chatting with an imported agent, refreshing its card, and ending access. Names the a2a_connections actions and which two steps only a person may take."
tags: [sharing, a2a, agents, pairing, connections, remote, public-link]
metadata:
  easy:
    emoji: "\U0001F517"
disable-model-invocation: true
---

# Sharing an agent with another installation

Two installations, two operators, two people who agree. Sharing one agent never shares the installation: the other side gets messages with that agent and nothing else -- no other agent, no files, no memory, no sight of this machine.

Your tool is `a2a_connections`. Actions: `list`, `inspect`, `publish`, `unpublish`, `request`, `revoke`, `forget`, and for a sandboxed agent `open`, `open_update`, `open_suspend`, `open_resume`, `open_rotate`, `open_close`.

## Two steps are a person's and refuse you every time

Reading a pairing code out, entering one, and saying the other person accepted it. Do not try; the refusal tells you to send the operator to **Connections** (Admin > Security), and that is the whole answer. The code moves between two humans over a channel they already trust -- a phone call, a message thread -- never through a chat, a transcript or a tool.

Everything else on this page you can do.

## Offering one of ours

`publish` takes a local agent and gives back a link. **The link grants nothing.** Whoever holds it sees a card and can ask; until a person here approves them with the code, they have no access at all.

The card is written FOR the share, by you or the operator: a name and a line about what the agent does, for people at another company who have never met it. Do not hand over the agent's internal name or its configured description. The picture is the agent's own.

`unpublish` stops offering it and ends every live grant. `revoke` ends one connection and leaves the others.

## Asking for one of theirs

They send a link. `request` with that URL starts it and returns a request id, then the operator opens Connections, reads the short code out to the other person, and that person types it in over there.

After they accept, the operator presses the finish button on the same page. Then the agent appears in our roster, marked "Shared with you".

## Working with an agent somebody shared with us

Chat with it exactly as with any other agent: open a chat and send. The turn runs on their machine, so its model, tools, files and memory are theirs and none of ours -- our settings pages do not offer them for it, and neither should you.

**Everything typed in that chat is read by their operator.** Say so before the operator puts anything sensitive in one.

Its name and picture are a copy taken at the moment of pairing and kept, so a face cannot change behind the person who approved it. **Refresh card** on the agent's own page asks their installation for the current one. When their installation cannot be reached it says so and keeps what we have.

`forget` takes the row out of our roster; it also ends the access if it is still live.

## Opening a sandboxed agent to anyone

A second way to share, with no pairing and no approval, for a website chat or a third-party system: anybody with the address talks to the agent. **Only an agent in the jail** -- everything an open link admits is a stranger, and the jail is what bounds what they can reach. The tool refuses any other agent and says so.

### Ask these three before you open anything

The operator chooses each one, and "no limit" is a real answer. Ask in plain words with the trade-off, in one question, and open with exactly what they said:

- **Spending protection** -- a cap on turns a day. Without it the link answers as much as it is asked to; with it, it stops when the day's count is met.
- **A per-conversation limit** -- turns one visitor's conversation may take. A limit here can cut a customer off mid-sales-call, which is why nobody sets one for them.
- **How long a visitor's chat is kept** -- with no answer they are kept until somebody deletes them. Say that before they choose; it is a privacy decision, not a default.

Leave out what they did not ask for. `dailyAllowance`, `turnsPerConversation` and `retentionDays` each take a number or null, and omitting one leaves it off.

Flood protection is always on whatever they choose, and is not something they turn off: a cap on messages a minute and on replies open at once from one network address. Its sizes are in the answer the tool gives you. It tells visitors apart by address, so an installation behind a reverse proxy has to list that proxy in `gateway.trustedProxies`; behind a proxy that is not listed, every visitor shares one bucket.

The link never expires by itself. It ends when somebody closes or rotates it, or when the agent leaves the jail -- then it suspends itself, and `open_resume` works again once the agent is back in.

The address answers at once. It is a plain A2A endpoint: a website or a third-party system talks to it with any client built for the protocol, and needs nothing of ours. The address is the credential, so anybody who has it can use the agent; hand it over the way you would a password.

**For whoever builds the website:** the address is itself the agent card URL. An A2A client's default discovery adds a well-known path to a base address, which drops the token from this one and finds nothing; give the client the address as the card URL (in `@a2a-js/sdk`, `createFromUrl(address, "")`). The conversation id and the task id the endpoint returns are that one visitor's session secrets. Whoever holds them is that visitor. Keep them in the page's memory, and never put them in a URL.

**Sending.** A plain `SendMessage` waits for the agent and answers with its reply as a message, for up to about 45 seconds. Past that it answers a task that is still working; the reply is then read by subscribing to that task (`SubscribeToTask`), and the task shows as finished only once somebody has. A caller that does not want to wait sets `returnImmediately`. Every message needs a `messageId` of its own: one that was already used in the same conversation is taken as the same message again and gets no reply. For anything that may take longer, use the streaming call (`SendStreamingMessage`), which is kept alive while the agent thinks.

A visitor who meets a limit, or sends too fast, gets an ordinary message saying so, in the operator's own words when they gave you a line for it (`visitorNotice`). Their conversation is not ended by it.

`open_suspend` stops it admitting and keeps its conversations. `open_rotate` gives a new address and ends every conversation the old one was carrying. `open_close` ends it for good; opening again later gives a different address.

## What is not built

Say these are not available rather than improvising around them:

- A shared agent cannot be given work as a teammate or a subagent. Chat with it directly.
- Sending files to or from a shared agent is not something an operator can use yet.
- There is no way to change a shared agent's model, tools, workspace or memory from here. Those belong to the installation that hosts it.

## The page

Connections (Admin > Security) is where a person publishes, approves, revokes and manages public links, and it is the only place a code can be read or entered. For what each part of that page does, take the skill named on the Connections row of `ui-assistant-sitemap`.
