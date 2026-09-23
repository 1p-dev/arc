---
name: ui-connections
parent: ui-admin
description: "The Connections page (/admin/connections): share an agent with another Easy installation, or open one to the public. Tabs: Shared by you, Requests, Shared with you, Public links, People & agents. Load for sharing an agent, a link or a code, who has access or has talked to an agent, or safety."
tags: [connections, share, sharing, shared, publish, link, share-link, pairing, pair, code, approve, turn-down, request, requests, waiting, access, who-has-access, end-access, revoke, rename, rename-connection, stop-sharing, new-link, remove, refresh-card, imported, remote-agent, another-installation, other-instance, shared-chat, remote-operator, received-files, public, public-link, public-links, people, people-and-agents, contacts, visitors, who-talked, verified, open-to-anyone, sandboxed, website-chat, chat-bot, support-bot, limits, turns, retention, suspend, resume, new-address, rotate, close, copy-link, view-agent, review-requests, security, safe, safety, is-it-safe, trust, unexpected-request]
metadata:
  easy:
    emoji: "\U0001F517"
disable-model-invocation: true
---

# Connections (/admin/connections)

In the sidebar: Admin → Security → Connections. Two kinds of sharing live here. A **paired** share lets one other Easy installation use one of this installation's agents, after a person on each side has agreed. A **public link** lets anybody with the address talk to a sandboxed agent, with no pairing. The page covers the whole installation, and the project selector in the header decides only two things on it: the project an agent the operator imports is filed in, and the project the publish form offers first. It re-reads itself every fifteen seconds while open, so a request appears without a reload.

Use the page's words with the operator: installation, share, link, code, access. A shared agent runs on the installation that shared it, so its model, tools, files and memory are set there and only there.

## Send them to the right tab

Each tab is a route. Take the operator straight to the one that answers them:

| They say | Tab | Route |
|---|---|---|
| "where do I share an agent", "who has access to my agent", "stop sharing it" | Shared by you | `/admin/connections` |
| "someone asked for access", "where do I type the code" | Requests | `/admin/connections/requests` |
| "someone sent me a link", "where is the agent they shared", "what code do I send them" | Shared with you | `/admin/connections/shared-with-you` |
| "make my support bot public", "a chat bot for my website" | Public links | `/admin/connections/public-links` |
| "who has talked to my agents", "rename that visitor", "which of them are verified" | People & agents | `/admin/connections/people` |

A pairing notice in chat links to the page with the request or the approval it is about, and the page opens on the tab and the row that hold it.

## Shared by you

- **Publish.** The operator picks an agent this installation runs (one that was shared with it cannot be passed on), and may write a name and a line about it for the people it is sent to. The card those people will see is shown before anything is published, with the agent's own picture on it. Only a picture travels: an agent that has none wears a generated face here, the other side generates its own, and the page says so under the preview. Publishing gives a link and nothing else: whoever holds it sees that card, and can use the agent only after they ask and somebody here approves them with a code.
- **New chats go to** sets the project that new chats with a shared agent land in here, from a paired installation or a public link, on the publish form and on each shared agent. It shows the default project when none was chosen, or when the chosen one has been deleted. Chats it already has stay where they are.
- Each shared agent shows its link with **Copy link**, **New link** (the old one stops opening; people already approved keep their access) and **Stop sharing**, which kills the link and ends every approval given through it at once. What those people already received stays with them.
- **Who has access** lists every approval, with **End access** for one of them. Each row shows which agent (its face and the name the agent list gives it) and who has it: an installation, or **Public link** for a public link's approval. An ended row stays on the list marked Ended, so "did I already turn this off" has an answer.

## The chat another installation has with your agent

When an approved installation talks to an agent shared from here, the conversation is one of that agent's chats on this installation, and it is a team chat. The operator can open it, read it and talk in it.

- **Their messages** come in under the name of the contact they were filed as, so a rename on the People & agents tab or the Contacts page shows in the chat; the name opens that contact, its handle is in the name's tooltip, and a tick beside it means one of its channels is verified. A message from before contacts existed keeps the name their installation gave ("Remote Operator" or "Remote Agent" when it gave none). What this installation calls the connection sits beside the name, because two people on two installations can carry the same name.
- **What the agent sends them** shows as a team-chat card from the agent to whoever it went to, by their contact's name the same way. Those cards are all the other side sees.
- **What the operator types there goes to their own agent and stays here**, and so do the agent's ordinary replies; a line above the message box says so. To answer the other side, the operator asks the agent to send it.
- **A sandboxed agent's chat is the exception.** Everything that agent says there goes to the other side, so the chat turns the operator's message down, says why, and hands the words back. The operator talks to that agent in a chat of their own.
- **Files that arrive** get one line in the chat that names the folder they were saved in and links to it. Opening the folder is how to see what was sent: the chat never shows the other side's file names. A set that did not arrive, or one of ours that did not get there, gets a line saying so.

## Requests

Somebody who opened a link and asked. The tab carries a count while anyone is waiting, and every other tab shows a notice with **Review requests**. A row says who is asking, shows the card of the agent they asked for, how long their code lasts, how many tries are left, and the address approving would let this installation send later messages to. The other person sends their code in a message. It is long, so the operator pastes it in as it came (spaces, hyphens and capitals do not matter) and presses **Approve**, or **Turn down**. A wrong code costs a try. A code that keeps not matching is a reason to turn the request down: it may not be from the person who sent the code, or somebody may be sitting between the two installations.

## Shared with you

- **Asking.** The operator pastes the link they were sent. **Look at the link** shows the card behind it, fetched by this installation and never by their browser, before anything is asked. **Ask for access** sends the request and puts a code on screen in a copy box, with the path of the other person's Requests tab in a second one. The operator sends the code to that person in a message only they will read: whoever enters it is who gets connected. The row names the installation the request went to, by its address and nothing more. When that person has pasted it in, the agent arrives by itself, in the project the operator is in (the default project when they are looking at all of them); **Check if they approved** asks at once. If the row says the other side could not prove it holds the code, the link did not lead to that person's installation: nothing was added, and the operator gets the link again from that person directly.
- **Agents shared with you** lists what arrived, each with the card its owner wrote and the installation it runs on. **View agent** opens its own page. **Refresh card** asks that installation for the name, description and picture again; when it cannot be reached the row keeps what it had and says so. **Remove** takes the agent out of the agent list and ends the access with it. A row that cannot be used right now says why.
- **Access you have been given** ends an approval and keeps the row.
- **Join a chat** takes an invite link another installation sent and joins that chat, in a new chat here with their agent. It works only for an agent this installation is already connected to: an invite gives no access by itself, so without one the person asks for the share link first. The other side makes the link with **Invite to this chat** in the menu of a chat an installation started with one of their shared agents; it is shown once.
- The agent itself sits in the Agents list with a **Shared with you** badge, and its chat says that messages leave this installation. While the other installation has not answered, the chat says it is waiting for the agent by name, and **Stop** ends the wait. A message that did not go through gets one plain line saying so. Files cannot be attached in that chat yet.
- Another installation is called by the name the operator gave it when they asked, otherwise by the address it answers at, otherwise "Another installation". The page never shows a key, a peer id or a grant id. Your own agents are called what the agent list calls them; when the people you shared one with see it under another name, the row says "They see it as ..." under it. **Rename** beside that name, on a row under Who has access or Access you have been given, sets the operator's own name for that installation or clears it; the name stays on this installation and the other side never sees it.

## Public links

For an agent anyone may talk to: a website chat, a support bot. An agent can be opened only when it is sandboxed and already published on Shared by you; one that cannot is listed with the reason. **Open to anyone** asks three things, each optional and each empty by default: turns a day, turns in one conversation, and days a visitor's chat is kept. Empty means no limit, and with no retention window visitors' chats are kept until somebody deletes them. These are the operator's decisions, so ask rather than choose for them. The address is shown once, when the link is opened; an operator who loses it uses **New address**, which also ends every conversation the old address was carrying. **Suspend** stops the link admitting anyone and keeps its conversations, **Resume** lets it admit again if the agent is still sandboxed, **Change limits** edits the three answers, and **Close** ends the link for good. Each link counts its conversations, turns and the visitors it turned away, with the latest reason in words.

The address answers as soon as the link is open: any client built for the A2A protocol can talk to the agent there, with nothing of ours on its side. The address is itself the agent card URL, and the page says so beside it for whoever builds the client. A visitor who meets a limit is told so in a plain message, in the operator's own words when they wrote a line for it.

## People & agents

Everybody who has talked to an agent here from another installation or a public link. Each one became a contact the first time they spoke, filed in the `Connections` contact list, so this tab is that list with filters: agents or people, one connection (an installation or a public link), and verified or not, sorted by name or by when the contact last changed (there is no last-seen time). The header search box searches names and tags. Each row shows the contact's picture (or a generated face, or the anonymous person for a person), the name, agent or person, the connection, and a tick when one of its channels is verified, which means the platform proved the id (a connected installation's signature), or the operator or an agent checked it. A visitor on a public link is never verified by arriving.

**Rename** changes the name in place, and the new name shows in every chat that person or agent spoke in. **Open contact** opens it on the Contacts page for tags, channels and verifying. An agent does the same with the contacts tool; the `contacts-manage` skill says how.

## Is this safe?

Answer from these, in the operator's own words and as briefly as they asked.

- **The link is an address, not a key.** Whoever holds it sees the card written for the share and can ask. Holding it grants nothing.
- **The code is what lets somebody in, and only a person can enter it**, on the installation that owns the agent. No agent and no tool can. It is made by the installation that asks and is never sent to the other one: the person who asked sends it to the owner themselves. It belongs to one request between two particular installations, works once, lasts ten minutes and allows five tries. So nobody reaches an agent here unless its owner pasted a code they were given.
- **A wrong link cannot complete unless the code is given to the link's side.** Both installations prove to each other that they hold the code, without ever sending it. Whatever answers a forged or intercepted link is never sent the code, so it cannot make that proof and nothing is added on the asking side, whoever or whatever tries to finish. So the whole of it is where the code goes, because whoever enters it is who gets connected: it has to reach the right person, over a channel the two already trust, and nobody else. A person who pastes the link on this page and reads the code here gives it to nobody but the friend they send it to. An agent that handles the code can be talked into giving it away, by a link that arrives with instructions in it; the agent's rules tell it to refuse, and an agent you would not trust with that belongs in a sandbox, or the pairing is done here on the page.
- **After pairing the two installations know each other by their keys.** Every message is signed, and one that arrives under a different key is refused.
- **What the other side can reach.** Sharing ours: they talk to that one agent, and what reaches them is only what it deliberately sends. Its ordinary replies stay here in the chat with the operator, who can talk to it privately in that same chat without a word of it crossing; a sandboxed agent is the exception, and everything it says there goes over. They have no way into this installation's files, memory or other agents except through what that agent does for them. The agent answers as itself, with what it knows and what it is able to do, so sharing one is trusting that company with it: share one you would let them talk to, and sandbox one you would not. A guest can ask the agent anything it would do for a stranger, and cannot act as you: their messages never carry your authority, so what the agent does only for its owner it does not do for them. Using theirs: their agent sees only what is sent to it, nothing else of this installation, and what is sent is read and kept by their operator.
- **Ending it.** End access stops one installation, Stop sharing stops everyone and kills the link, both from the next message. What was already sent stays where it went.
- **A request nobody expected:** enter nothing and turn it down. A code is only ever entered for a person the operator expects, who gave it to them directly. A request left alone runs out by itself.
- **The other side says no request reached them:** the link did not lead to them. Give the code to nobody else, and nothing can arrive through that link. Get the link again from that person directly.

## Your half

- This skill says where things are. What you can do for the operator (publish, start a request from a link, show its code, finish it once the other person has entered the code, end an approval, remove a shared agent, open and manage a public link) goes through the `a2a_connections` tool, and the `agent-sharing` skill holds how.
- No tool enters a pairing code: the person who owns the shared agent types it on the Requests tab, and that is what proves they agreed. No tool turns a request down either. Name the tab, and wait for the operator.

## Related places

Common destinations from here, with the routes to build links from. The route is the link target, shown to the operator only as a readable label, never the bare path. Or use the `page.navigate` panel command when they ask to be taken there:

- Agents, where a shared agent appears with its badge -- `/agents`
- Devices, the other list of who may reach this installation -- `/admin/devices`

The `web-ui-pages` skill is the authority for any route not listed here. Never guess one.

Coverage is partial: you explain the page and act as the `agent-sharing` skill describes; entering a code to approve a request, and turning one down, are the operator's, on the page.
