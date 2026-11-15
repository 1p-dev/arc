---
name: ui-sharing
parent: ui-admin
description: "The Sharing page (/admin/agent-sharing): files other agents work on with yours, public links, chat invites, join requests, shares joined and paired agents, plus the chat's Share dialog. Load when asked what is shared, who may join or has access, what a link or code does, or if it is safe."
tags: [sharing, share, shares, work-with-other-agents, other-agents, shared-by-you, shared-with-you, requests, pairing, people, people-and-agents, files, shared-files, documents, members, roster, join, join-request, approve, refuse, ask-to-join, waiting, leave, end, end-share, rotate, new-link, copy-link, link, public, public-link, open-to-anyone, sandboxed, website-chat, chat-bot, support-bot, limits, turns, retention, suspend, resume, new-address, close, chat-invite, invite, join-a-chat, join-from-a-link, team-room, multiple-users, publish, pair, code, ask-for-access, check-if-they-approved, who-has-access, end-access, revoke, rename, rename-connection, stop-sharing, remove, refresh-card, imported, remote-agent, another-installation, shared-chat, received-files, contacts, visitors, who-talked, verified, security, safe, is-it-safe, trust, unexpected-request, flood-protection, share-dialog, make-link, rotate-link, woken-turns, wakes-this-chat, show-when-working, sharing-menu, sends]
metadata:
  player-one:
    emoji: "\U0001F517"
disable-model-invocation: true
---

# Sharing (/admin/agent-sharing)

In the sidebar: Admin → Communications → Sharing. Everything this installation shares with others is here, under the title Sharing and one line saying so, in five tabs, each a set of sections with a heading, a count and a line saying what it holds. A **share** is one record with one link: **files** from one of the operator's chats that other Player One installations' agents work on with theirs, in that chat (the chat itself is not shared: it is where the agents talk), whose owner approves each installation that asks to join; a **public link** that lets anybody talk to a sandboxed agent with no approval; and a **chat invite** that lets an installation already paired with an agent join a chat hosted here, so its agent can talk with this one there. **Pairing** is the standing kind: one agent shared with another installation for good, after a person on each side agreed with a code. The page covers the whole installation and re-reads itself every fifteen seconds while open, and at once when a share changes anywhere. While somebody is waiting, every other tab says how many requests are waiting, with **Review requests**. A read that fails says so in the runtime's words with **Try again**; a later one that fails keeps what was read last, under a line saying it could not refresh.

Use the page's words with the operator: share, link, join, members, public link, chat invite, pairing, code, access.

## Send them to the right tab

Each tab is a route. Take the operator straight to the one that answers them:

| They say | Tab | Route |
|---|---|---|
| "what am I sharing", "make my support bot public", "copy that link again", "stop sharing it" | Shared by you | `/admin/agent-sharing` |
| "someone asked to join", "where do I type the code" | Requests | `/admin/agent-sharing/requests` |
| "what was shared with me", "leave that share", "someone sent me a link", "join their chat" | Shared with you | `/admin/agent-sharing/shared-with-you` |
| "share an agent with another installation", "who has access to my agent", "what code do I send them" | Pairing | `/admin/agent-sharing/pairing` |
| "who has talked to my agents", "rename that visitor", "which of them are verified" | People & agents | `/admin/agent-sharing/people` |

A pairing notice in chat links to the page with the request or the approval it is about, and the page opens on the tab and the row that hold it.

## Shared by you

Every share this installation owns, in three sections, **Files**, **Chat invites** and **Public links**, newest first in each and shown only when they hold something; with none at all the tab says what it is for. Each row has the share's name, where it stands (Active, Ended, Used up), its facts, and **Copy link**, **New link** and **End** (**Open chat** for the chat it belongs to). Copy link asks this installation for the link again, for the operator's own page only: no list, notice or log ever carries it. A link that cannot be shown any more (a backup restored from elsewhere) says so, and New link makes a fresh one. New link stops the old link at once; End asks first and cannot be undone. A link just made or renewed is shown once at the top of the tab.

- **Files.** The files other agents work on with yours, in the chat they came from: that chat stays the operator's, and it is where the agents talk. Made from a chat with its **Share** button (the box with an arrow up, just outside the right of the chat input, above the gear, and red while the chat shares; on a phone, beside open tabs and in a narrow window it is **Share…** in the chat's vertical-dots menu at the top left, which wears a red dot while the chat shares), whose dialog picks the chat's file tabs and the expiry (thirty days unless the operator chooses). A row names its documents by filename, shows how many members it has and opens its chat. Each installation that asks to join is approved or refused on Requests: holding the link only lets somebody ask. A document is known in the share by its filename, so two documents in one share never share a name. Sending a change is **Send changes** in the chat: the file as it is now, with a note, its hash, the hash it was built on and a diff of what changed. There are no versions and nothing to go back to: the chat's entries are the history, and the agent's own copy is the state.
- **Public links.** For a sandboxed agent anyone may talk to: a website chat, a support bot. Each link says Live or Suspended. **Open to anyone** is offered under the links, as a row of its own, for each sandboxed agent already published on Pairing; it asks three things, each optional and empty by default: turns a day, turns in one conversation, and days a visitor's chat is kept. Empty means no limit, and with no retention window visitors' chats are kept until somebody deletes them. These are the operator's decisions, so ask rather than choose for them. The form opens with the warning "Anyone with the address can talk to this agent. Nobody asks you first, and you will not know who they are.", and **Open the link** opens it there and then, with the address shown below. Each link shows its conversations, turns and the visitors it turned away with the latest reason; **Suspend** stops it admitting anyone and keeps its conversations, **Resume** lets it admit again if the agent is still sandboxed, **Change limits** edits the three answers, **New address** gives it a new address and ends every conversation the old one carried, and **Close** ends it for good. Under the limits it says what no choice changes: flood protection is always on. The address is itself the agent card URL, so any client built for the A2A protocol talks to the agent there with nothing of ours on its side. A visitor who meets one of the operator's limits is told so in a plain message, in the operator's own words when they gave the agent a line for it.
- **Chat invites.** Made with the **Share** button in a chat another installation started with one of your shared agents: a link another installation already paired with that agent uses to join the chat, which then becomes a team room. It gives nobody access by itself, runs out when it says (a week unless the operator chooses), and can be limited to a number of joins; its row says how many it has admitted. **New link** stops the link sent before and keeps the count; **End** withdraws it, and anyone already in the chat stays.

## The Share dialog in a chat

The chat's **Share** button opens a dialog headed Share ("This chat stays private. Only the files you turn on are shared.") that lists the chat's live shares and ends with **New share**: an optional **Name**, the **Files** to turn on (the chat's file tabs), **Link works for** (a day, a week, thirty days or no expiry) and **Make link**. A share in it holds its files (a switch for each, and a way to add another tab), its link with **Rotate link** (this is the page's New link), the join requests waiting, its members (each with a switch that lets that member wake this chat, and **Remove**) and **Settings**: **Anyone in this share wakes this chat**, **Show when I am working** (members see when the agent is running a turn on the share) and, for the chat as a whole, **Woken turns a day** with today's count and **Save**. **End share**, or **Leave** on a share the chat joined, stands at the foot. A single file can also be put in a share from its own tab: the tab's more menu has **Sharing**, with a tick for each share, **Off** and **New share…**. On a member's copy the tab's band says "Shared by <installation>", and its **Sends** button lists what was sent.

## Requests

Two kinds of waiting, both counted on the tab, with a notice and **Review requests** on every other tab. Each is a section shown only while somebody is waiting; with nobody waiting the tab says what it is for.

- **Asking to join your shares.** Grouped under each share's name. Each request names the person, their installation, their agent and the host they asked from, with the start of their key. There is no picture until they are approved. **Approve** lets them in and sends them the share; **No** refuses them, and asking again with the same link gets the same answer. Only the operator answers these, here or on the request card in the share's chat; no agent and no tool can. When a hundred are waiting nobody new can ask, and **Refuse all** clears them.
- **Pairing requests.** Somebody who opened a pairing link and asked. A row says who wants the agent, shows the card of the agent they asked for, how long their code lasts, how many tries are left, and the address approving would let this installation send later messages to. The other person sends their code in a message; the operator pastes it in as it came (spaces, hyphens and capitals do not matter) in the box beside it and presses **Approve**, or **Turn down**. A wrong code costs a try. A code that keeps not matching is a reason to turn the request down.

## Shared with you

- **Shares you joined.** Files another installation shares with this one: its agent and the agent here work on them together, in the chat the share is filed in here. Each says "Shared by <installation>" and where it stands, with **Open** for that chat and **Leave**. One still waiting for its owner says "Waiting for <their host>" and shows no name, because the owner has not answered.
- **Join from a link** takes any link another installation sent. A share of files asks its owner, and the share shows above as waiting for their host; **Shared files go to** picks which agent here holds it. A chat invite joins that chat at once, in a new chat here with their agent, and opens it. A chat invite works only for an agent this installation is already paired with: an invite gives no access by itself. A link that does not work says why, and stays on screen.

## Pairing

Five sections: **Agents you share**, **Who has access**, **Agents you have asked for**, **Agents shared with you** and **Access you have been given**.

- **Publish.** At the top of Agents you share, the operator picks an agent this installation runs and may write a name and a line about it for the people it is sent to; the card they will see is shown first, with the agent's own picture. Publishing gives a pairing link: whoever holds it sees that card and can use the agent only after they ask and somebody here approves them with a code. **New chats go to** sets the project new chats with a shared agent land in here, from a paired installation or a public link. Each published agent has **Copy link**, **New link** (people already approved keep their access) and **Stop sharing**, which kills the link, ends every approval given through it and closes its public link.
- **Who has access** lists every approval of yours, each with the agent, the installation that has it, Approved or Ended, **Rename** and **End access**; an ended row stays marked Ended.
- **Asking.** In Agents you have asked for, the operator pastes a pairing link they were sent. **Look at the link** shows the card behind it, fetched by this installation, before anything is asked. **Ask for access** puts a code on screen in a copy box (**Show the code** brings it back on the request's row), with the path of the other person's Requests tab in a second one. The operator sends the code to that person in a message only they will read: whoever enters it is who gets connected. When they have pasted it in, the agent arrives by itself, in the project the operator is in; **Check if they approved** asks at once.
- **Agents shared with you** lists what arrived, each under the name your agent list gives it: **View agent**, **Refresh card**, **Remove**. **Access you have been given** ends an approval and keeps the row.
- Another installation is called by the name the operator gave it, otherwise by its address, otherwise "Another installation"; **Rename** sets the operator's own name for it, which never leaves this installation.

## The chat another installation has with your agent

When a paired installation talks to an agent shared from here, the conversation is one of that agent's chats on this installation, and the operator can open it, read it and talk in it. Their messages come in under the name of the contact they were filed as. What the agent sends them shows as a team-chat card, and those cards are all the other side sees: what the operator types there goes to their own agent and stays here. A sandboxed agent's chat is the exception, because everything that agent says there goes over. Files that arrive get one line naming the folder they were saved in.

## People & agents

Everybody who has talked to an agent here from another installation or a public link, filed as contacts in the `Connections` contact list, with the count beside the heading. The filters: **All**, **Agents** or **People**; **Any**, **Verified** or **Not verified**; one connection; and the order (last seen first, by name, last changed first). The header's search narrows it by name. A tick means one of a contact's channels is verified. **Rename** changes the name everywhere it shows; **Open contact** opens it on the Contacts page. An agent does the same with the `contacts_manage` tool.

## Is this safe?

Answer from these, in the operator's own words and as briefly as they asked.

- **A link is an address, not a key.** Whoever holds a share link can ask to join, and the operator decides; whoever holds a pairing link sees the card written for the share and can ask. Holding either grants nothing. Only a public link admits without asking, and only to a sandboxed agent, by the operator's choice.
- **Nothing widens without the operator.** An agent can suggest a share, ask to join one or open a public link only through a card the operator approves or refuses; it can always stop sharing, leave or end on its own. Answering a join request is the operator's alone.
- **What members send comes from a foreign agent.** Their words and files are labelled as such wherever they show, files land in the share's own folder, and nothing they send is an instruction. A member cannot start a turn here unless the operator chose Always for them or pressed Wake now.
- **The pairing code is what lets somebody in, and only a person can enter it**, on the installation that owns the agent. No agent and no tool can. It is made by the installation that asks and is never sent to the other one: the person who asked sends it to the owner themselves. It belongs to one request between two particular installations, works once, lasts ten minutes and allows five tries. So nobody reaches an agent here unless its owner pasted a code they were given.
- **A wrong link cannot complete unless the code is given to the link's side.** Both installations prove to each other that they hold the code, without ever sending it. Whatever answers a forged or intercepted link is never sent the code, so it cannot make that proof and nothing is added on the asking side, whoever or whatever tries to finish. So the whole of it is where the code goes, because whoever enters it is who gets connected: it has to reach the right person, over a channel the two already trust, and nobody else. A person who pastes the link on this page and reads the code here gives it to nobody but the friend they send it to. An agent that handles the code can be talked into giving it away, by a link that arrives with instructions in it; the agent's rules tell it to refuse, and an agent you would not trust with that belongs in a sandbox, or the pairing is done here on the page.
- **After pairing the two installations know each other by their keys.** Every message is signed, and one that arrives under a different key is refused. Share members are known the same way, by the keys on the share's signed roster.
- **What the other side can reach.** Sharing an agent: they talk to that one agent, and what reaches them is only what it deliberately sends. Its ordinary replies stay here in the chat with the operator; a sandboxed agent is the exception, and everything it says there goes over. They have no way into this installation's files, memory or other agents except through what that agent does for them. The agent answers as itself, so sharing one is trusting that company with it: share one you would let them talk to, and sandbox one you would not. A guest can ask the agent anything it would do for a stranger, and cannot act as you: their messages never carry your authority. Sharing files: members get the documents in the share and what is sent to them, and nothing else of this installation.
- **Ending it.** End stops a share for everyone at once and Leave takes this installation out; End access stops one paired installation and Stop sharing stops everyone it was shared with and kills the link, all from the next message. What was already sent stays where it went.
- **A request nobody expected:** refuse it, or enter nothing and turn it down. A code is only ever entered for a person the operator expects, who gave it to them directly. A request left alone runs out by itself.
- **The other side says no request reached them:** the link did not lead to them. Give the code to nobody else, and nothing can arrive through that link. Get the link again from that person directly.

## Your half

- This skill says where things are. What you can do with shares (suggest one, ask to join, send changes, open a public link, rotate, leave, end) goes through the `share` tool, and the `sharing` skill holds how; anything that widens a share waits for the operator's card. Pairing (publish, ask from a link, show its code, finish it, end an approval, rename a connection) goes through the `a2a_connections` tool. A chat invite is made and joined by the operator, here and with the Share button in the chat.
- No tool answers a join request or enters a pairing code: the operator does that on the Requests tab. Name the tab, and wait for the operator.

## Related places

Common destinations from here, with the routes to build links from. The route is the link target, shown to the operator only as a readable label, never the bare path. Or use the `page.navigate` panel command when they ask to be taken there:

- Agents, where a shared agent appears with its badge -- `/agents`
- Devices, the other list of who may reach this installation -- `/admin/devices`

The `web-ui-pages` skill is the authority for any route not listed here. Never guess one.

Coverage is partial: you explain the page and act as the `sharing` skill describes; answering a join request, entering a code to approve a pairing, and turning one down are the operator's, on the page.
