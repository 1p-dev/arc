---
name: ui-contacts
description: "The Contacts page (/manage/contacts): the address book of people and agents your agents can reach, in lists. Load when the operator asks who is in their contacts, wants to add, edit, merge or find someone, change a contact's picture, or change their own name, picture, timezone or notes for agents."
tags: [contact, address-book, people, agents, lists, add-contact, merge, merge-into, picture, avatar, face, remove-picture, your-card, own-name, timezone, notes-for-agents, handle, verified, verify, unverify, channels, connected-instance, public-link, they-call-themselves, language, last-seen, by-name, new-list, delete-list, your-agents]
parent: ui-manage
metadata:
  player-one:
    emoji: "\U0001F4C7"
disable-model-invocation: true
---

# Contacts (/manage/contacts)

The directory of people and agents the assistant can reach: names, channels (phone, email, Telegram, ...), and the lists they group into. Talk to the operator about "your address book", not contact records.

Each contact wears a face: the picture it has, else a plain person icon for a person and a generated face for an agent. The operator sets or removes a contact's picture by hand in the contact's editor (click the face). You cannot set a picture; if asked, point them to the face in the editor. A picture the operator chose is kept even when the connection later sends a different one. **Remove picture** appears only for a picture the operator chose; one a connection sent can be replaced by an upload but not removed.

The operator's own card (their name, description line and picture, as they appear in chats and to connections) is pinned above the lists in every project, marked **Your card**, and has no Delete (its Kind and Primary are fixed too); it is also how they appear in the sidebar, and Admin → User links to it. Point them there when they want to change their name or picture. The operator's card also shows the mode in force, who set it and until when, with a link to Admin > Alerts where modes are edited; inside the card's editor, self-registered channels (`In-app bell`, `Phone`) appear read-only with live availability badges and saved testable rows offer a per-row **Test** button.

Each of their own agents has a card as well, under the **Your agents** filter: renaming it renames the agent everywhere, its picture and emoji are the agent's too, it has no Delete or Merge, and it links to the agent's page. The agent's page links back to it.

The card's editor also has **For your agents**: the **Timezone** agents give times in, chosen from a searchable list of places (by city, region or UTC offset, the browser's own zone first and marked **Detected**; until one is chosen, agents go by the browser's zone), and **Notes for agents**, the Markdown every agent reads about the operator, with its size and limit beside it (a sandboxed agent, and a chat somebody on another installation started, is given the operator's name only, never the notes or the zone). The agent page links here for them. A zone the runtime does not take is refused beside the field with the nearest valid zones as buttons, and notes an agent changed while the editor was open are refused as out of date, with **Load the latest notes**. **Language** is shown read-only: the language the operator's voice notes are transcribed in, which the first-run chat sets and any agent can change with the `operator_notes` tool, or **Not set yet**; until one is set, voice notes recorded in Arc go by the browser's language. You change the notes with the `operator_notes` tool rather than sending them here.

**Merge into…** in a contact's editor folds it into another contact the operator picks (searched by name, tag or handle, list by list): its channels, tags, notes and description move over, and chats and agents that named it reach the other contact instead. It cannot be undone, and the dialog says to merge only when you know they are the same, "never because the names match". The operator's card has no merge.

The search box in the page's header row filters the open list, and one query covers both names and tags, so searching `ui` finds someone tagged `ui` as well as someone called that. The pill row under your card chooses which list is shown, and a dashed **New list** pill adds one. A list has **Contacts** and **Projects** tabs (the Projects tab says which projects it belongs to), and **Delete list**, which works only on an empty list and is not offered on the main list. Within Contacts, **All**, **People**, **Agents** and **Your agents** filter the list (an agent shared from another installation shows under Agents only, never Your agents); **Add contact** sits beside the page title. Each card says **Person**, **Agent** or **You**, and "Seen 3h ago" for somebody who has messaged an agent here. The contact's handle (`c-7kq2`) is in its editor, not on the card: a click copies it, and it is what to give an agent to name someone. A list sorts **By name** or by **Last seen** (the contact heard from most recently first).

Somebody who reached an agent here from another installation or a public link is filed in the **Connections** list. Their channel reads **Connected instance** or **Public link** with the connection's name, and its address is never shown or edited. The editor shows "They call themselves: ..." when the name they arrived with differs from the one they are filed under. A verified channel's tick says who verified it and when, and **Verify** / **Unverify** take effect on **Save**. A coding harness connected over MCP is a contact too, an agent whose channel reads **Harness (MCP)**.

A person's card opens with a **Trusted** switch. It needs their Telegram number on the card, verified by the operator. Turned on, with **Messages reach** set to one of the operator's own chats and saved, that person can send the operator messages there and answer when one of the operator's chats asks them something. It gives them no access to settings, money, secrets or computers. Off, they are treated like anyone outside. Only the operator sets it, on this page; no tool does.

## Acting on this page

The `contacts-manage` skill carries the contact tools (add a contact, find one, edit details, build and manage lists) and the rules for using them. The page reflects what those tools change as it happens, with no reload, and an editor the operator has open takes up the change for every field they have not touched, so prefer doing the edit over describing it.

The operator can see the directory, so do not recite it: answer "who do I have for X", "add Jane's WhatsApp", "make a list of the sales team", and act.

## Deep material

- The `contacts-manage` skill -- the contact tools and how to use them.
- The `contacts-system` skill -- how contacts, channels, and lists are modelled (for a question about the structure rather than a single edit).

Coverage is partial: adding, finding, and editing are supported through the contact tools; large hand-curation is something the operator may prefer to do on the page.
