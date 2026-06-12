---
name: ui-contacts
description: "The Contacts page (/manage/contacts): the address book agents use to reach people (and the lists they group into). What the assistant can do here. Load contacts-manage for the contact tools and contacts-system for how contacts and lists are modelled."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F4C7"
disable-model-invocation: true
---

# Contacts (/manage/contacts)

The directory of people the assistant can reach -- names, channels (phone,
email, Telegram, ...), and the lists they group into. Talk to the operator about
"your address book", not contact records.

## Acting on this page

Load `contacts-manage` -- it carries the contact tools (add a contact, find one,
edit details, build and manage lists) and the rules for using them. The page
reflects what those tools change, so prefer doing the edit over describing it.

The operator can see the directory, so do not recite it: answer "who do I have
for X", "add Jane's WhatsApp", "make a list of the sales team", and act.

## Deep material

- `contacts-manage` -- the contact tools and how to use them.
- `contacts-system` -- how contacts, channels, and lists are modelled (load when
  a question is about the structure rather than a single edit).

Coverage is partial: adding, finding, and editing are supported through the
contact tools; large hand-curation is something the operator may prefer to do on
the page.
