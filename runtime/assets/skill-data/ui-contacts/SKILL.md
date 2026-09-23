---
name: ui-contacts
description: "The Contacts page (/manage/contacts): the address book agents use to reach people (and the lists they group into). The contacts-manage skill carries the contact tools; the contacts-system skill covers how contacts and lists are modelled."
parent: ui-manage
metadata:
  easy:
    emoji: "\U0001F4C7"
disable-model-invocation: true
---

# Contacts (/manage/contacts)

The directory of people the assistant can reach -- names, channels (phone, email, Telegram, ...), and the lists they group into. Talk to the operator about "your address book", not contact records.

Each contact wears a face: the picture it has, else a plain person icon for a person and a generated face for an agent. The operator sets or removes a contact's picture by hand in the contact's editor (click the face). You cannot set a picture; if asked, point them to the face in the editor. A picture the operator chose is kept even when a connected agent later shows a different one.

The operator's own card (their name, description line and picture, as they appear in chats and to connections) is pinned above the lists in every project and has no Delete: point them there when they want to change their name or picture.

**Merge into…** in a contact's editor folds it into another contact the operator picks (searched by name or handle, list by list): its channels, tags and notes move over, and it cannot be undone. The operator's card has no merge.

The page has no search box of its own: the top bar's box filters the open list, and one query covers both names and tags, so searching `ui` finds someone tagged `ui` as well as someone called that. The pill row under the title chooses which list is shown; **Add contact** sits beside the page title.

## Acting on this page

The `contacts-manage` skill carries the contact tools (add a contact, find one, edit details, build and manage lists) and the rules for using them. The page reflects what those tools change, so prefer doing the edit over describing it.

The operator can see the directory, so do not recite it: answer "who do I have for X", "add Jane's WhatsApp", "make a list of the sales team", and act.

## Deep material

- The `contacts-manage` skill -- the contact tools and how to use them.
- The `contacts-system` skill -- how contacts, channels, and lists are modelled (for a question about the structure rather than a single edit).

Coverage is partial: adding, finding, and editing are supported through the contact tools; large hand-curation is something the operator may prefer to do on the page.
