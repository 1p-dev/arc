---
name: flowdown-compiler-contacts
description: "People are first-class contacts: any human a Flowdown flow addresses (ASK OPERATOR, a named person, notify team, draft to customer, send invite, post update) MUST be referenced as contact:<id>, a contact-list or a tag query, never an ad-hoc name, channel and address triple. Defines the shapes for source, manifest and artifact emission, and the pre-flight existence check. Load when the source FLOW.md addresses a human or its entry point accepts people."
color: indigo
emoji: "👥"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "👥"
---

# Flowdown Compiler — People are first-class contacts

The contacts directory is the canonical, system-wide source of truth for *who* the flow can address. It tracks display name, channels (email, telegram, sms, etc.), per-channel addresses, verification status, list/tag membership, primary status, and the mode that decides which channel is used. The runtime resolves `target:{kind:"contact", id}` through this directory at run time, so the flow can send via any of a contact's verified channels without baking addresses into the artifact.

**The directive**: anyone the flow addresses goes through the contacts
directory. No ad-hoc `{name, channel, address}` triples. No raw email
addresses or phone numbers in `defaultConfig`. No `to:["someone@..."]`
inline. Every named person is a contact reference at source time,
manifest time, and artifact-emission time.

## Why this rule is absolute

1. **Reply matching.** When `bob@example.org` replies to a scheduling
   email, the inbound channel.message provider tags the message with a
   `contactId` *only if* a contact owns that address. Ad-hoc invitee
   triples mean the reply arrives with no contact id and the flow can't
   tie it back to the campaign without brittle string-matching on the
   subject line or address.
2. **Channel preferences.** A contact might prefer Telegram during work
   hours and email at night, with SMS for `urgent` only. The runtime
   honours that automatically when you address `contact:<id>`. Ad-hoc
   `{channel:"email"}` ignores the preference and may wake people at
   2am with email when they wanted SMS.
3. **Verification + consent.** `contacts.verified=1` means "this person
   has confirmed this is their address". Sending to an unverified
   address can violate CAN-SPAM / GDPR consent rules; the runtime
   refuses for `urgent` deliveries by default. Ad-hoc addresses bypass
   that check entirely.
4. **Auditability.** "Who did the flow notify on Tuesday?" is a SQL
   query against `flow_events` joined on `contactId`. Ad-hoc addresses
   mean grep over a JSON blob in `payload`.
   A question or notice the flow sends to a person is also an item in the one inbox, tagged as the flow's and with its recipient, so the owner can see what waits on whom. Only the question or notice: the flow's conversation with them stays in the flow.
5. **One source of truth.** When the operator updates a phone number in
   the contacts UI, every running and future flow picks it up
   immediately. Ad-hoc addresses are frozen at compile time.

## Shapes — source, manifest, artifact

### In FLOW.md (the source)

People are referenced by their contact id, list, or tag query. Always
backticked so the linter can resolve them.

Good:

```markdown
**ASK** `contact:operator` "Approve the proposed schedule?"
**SEND** to `contact:alice` and `contact:bob` the draft schedule.
**NOTIFY** every `contact-list:list_main` member tagged `admin` of the booking.
```

Bad (caught by linter rule C8):

```markdown
**SEND** to alice@example.com and bob@example.org the draft.
**ASK** "Carol" for approval.
**NOTIFY** the team at admins@example.com.
```

For flows with an `## Entry Point` that accepts people as call-time
arguments, the arg type is a contact-id array, **not** an
ad-hoc-shape array:

Good:

```markdown
## Entry Point

- `meetingTitle` (string, required) — the meeting subject
- `invitees` (array of contactId, required) — list of contact ids;
  call site must resolve names to contacts first via `contacts_find`
- `requiredInvitees` (array of contactId, optional) — subset of invitees
  who must attend; defaults to all
```

Bad:

```markdown
## Entry Point

- `invitees` (array, required) — list of `{name, channel, address}`
```

If the caller doesn't have contact ids yet (e.g. the operator typed
"send to dev and carol"), the caller resolves them via
`contacts_find` BEFORE invoking the flow. The flow itself only sees
verified contact ids.

### In manifest.json (the compiled contract)

```jsonc
{
  "entryPoint": {
    "inputSchema": {
      "type": "object",
      "required": ["meetingTitle", "invitees"],
      "properties": {
        "meetingTitle": { "type": "string" },
        "invitees": {
          "type": "array",
          "items": { "type": "string", "description": "contact id" },
          "minItems": 1
        }
      }
    }
  }
}
```

The schema MUST type `contactId` fields as `string` with a
`description: "contact id"` so the system-level input-resolution layer
knows to validate against the contacts directory before the flow runs.

### In artifact.mjs (the emission)

```js
import { validateContactRef } from "flowdown-runtime/helpers";

async function main(rt) {
  // At main() entry, every contact-id arg is verified against the
  // directory — refuse early if any are missing rather than failing
  // partway through.
  for (const id of rt.input.invitees) {
    const c = await rt.contacts.get({ id });
    if (!c) return rt.result({
      ok: false, code: "missing_contact",
      missing: [id],
      message: `Invitee contact '${id}' not found in directory.`,
    });
  }

  // Send through the contacts addressing — runtime picks the channel.
  for (const id of rt.input.invitees) {
    await rt.notify_human({
      target: { kind: "contact", id },
      urgency: "normal",
      message: draftFor(id),
    });
  }
}
```

Give the level the message deserves, never a channel. An Urgent send carries a one-line reason written in the flow, which the person sees.

The artifact NEVER does:

```js
// ✗ Hand-rolled address routing
await rt.sendEmail({ to: invitee.email, subject: ..., body: ... });
// ✗ Ad-hoc channel decision
await rt.notify_human({ target: { kind: "email", address: invitee.email } });
// ✗ Defaulted address in config
const recipient = config.fallbackAddress || "ops@example.com";
```

Every one of those bypasses the directory.

## Lists — not everything goes in `list_main`

`list_main` is the operator's permanent network — colleagues,
recurring collaborators, themselves. **Cohorts get their own list**:
events, projects, customer organisations, campaigns, workshops.

A flow that addresses a cohort should be wired to ONE of these
shapes — pick at compile time with the operator:

| Wiring | When to use | Shape in FLOW.md |
|---|---|---|
| **Specific listId in bindings** | one-flow-one-cohort, list rarely changes | `bindings.listId = "list_local-strategy-2026"`; flow uses `rt.contacts.find({listId: config.listId})` |
| **`contactListId` Entry Point arg** | one flow, many cohorts; caller picks at run time | `- \`contactListId\` (string, required) — list of invitees`; flow uses `rt.contacts.find({listId: rt.input.contactListId})` |
| **`array of contactId` Entry Point arg** | caller hand-picks people from anywhere | `- \`invitees\` (array of contactId, required)`; flow resolves each via `rt.contacts.get` |
| **Tag query against `list_main`** | dynamic membership, "all admins" style | flow uses `rt.contacts.find({listId: "list_main", filterTags: ["admin"]})` |

The compile context records the chosen shape in section 2, Resolved dependencies and ingress. If the operator has not decided, the build chat resolves it before compilation rather than forcing a later recompile.

## Addressing a whole list — the ONE correct pattern (read this)

When the flow addresses **every member of a list** (a team, a roster, a
cohort — `contact-list:<id>`), there is exactly ONE correct shape:
enumerate the members, then send/ask each as an individual
`target:{kind:"contact", id}`. The runtime resolver only understands
`operator | contact | channel | session` targets — it has **no
list/roster target**, so you must expand the list yourself.

Enumerate with the paged retrieval primitive. To get the WHOLE list in
one call (paged internally — never silently truncated):

```js
// Every member of the list, however large. Use this for "ask/notify the team".
const members = (await rt.contacts.find({ listId: config.teamListId, all: true })).contacts;
for (const m of members) {
  await rt.notify_human({ target: { kind: "contact", id: m.id }, message, urgency });
}
// For an ask-and-collect (wait for each to reply), build a Fanout with one
// party per member:
const fanout = new Fanout(rt, {
  id: `team:${ref}`, rule: { kind: "all" },
  parties: members.map((m) => ({ id: m.id, target: { kind: "contact", id: m.id } })),
});
```

If you must page manually (e.g. processing in chunks), pass `limit`+`offset`
and read `total` / `hasMore` / `nextOffset` off the result:

```js
let offset = 0; const out = [];
for (;;) {
  const page = await rt.contacts.find({ listId, limit: 200, offset });
  out.push(...page.contacts);
  if (!page.hasMore) break;
  offset = page.nextOffset;
}
```

### WRONG shapes — never emit these (each ships an unrunnable build)

These all pass acceptance smoke (which stubs the recipient boundary) but
fail on a real run. Observed in real compiles — do not produce them:

```js
// ✗ list id used as a contact id — resolver looks up a contact named
//   "list_main" and returns missing_contact.
target: { kind: "contact", id: config.contactListId }
await rt.contacts.primary({ kind: config.contactListId });   // listId is NOT a kind

// ✗ a "contact-list" target kind — the resolver has no such case and
//   returns invalid_target.
target: { kind: "contact-list", listId: config.onCallContactListId }

// ✗ listId smuggled onto an operator target — resolveOperator reads the
//   ask's listId option, NOT target.listId, so this silently resolves the
//   MAIN operator, not the intended list.
target: { kind: "operator", listId: config.salesListId }
```

The single member case (the list's representative, not everyone) is a
normal `rt.contacts.primary({ listId, kind })` → `target:{kind:"contact",
id: primary.id}`. Pass the list via `listId`, never as `kind`.

### The list must actually be reachable (build gate, hard fail)

Emitting the right shape is necessary but not sufficient. The build gate now
HARD-FAILS (not warns) a flow that addresses a `contact-list:` whose list, at
build time, is **missing**, **empty**, or has **no member with a reachable
channel** (email / telegram / …). A flow that resolves to no-one is not an
accepted build — it would silently contact nobody on its first real run.

So a list reference is only done when the list exists AND has at least one member
with a channel. If it doesn't:
- **In a test**, populate it yourself via the contact tools — the operator
  authorised creating + filling lists during tests.
- **Otherwise**, this is a roster gap you cannot invent; surface it pre-flight
  (section 2 of `plan.md`) and have the operator fill the list before the compile
  commits, rather than shipping a build that emails no-one.

## Pre-flight responsibility split

| Who | When | What |
|---|---|---|
| **Build chat** (before compile) | when authoring/recompiling | Resolves every named human in FLOW.md to a contact id. If a contact / list is missing, helps the operator add it via `contacts-manage` (the "batch paste-and-add" recipe handles the common "I pasted a block of attendees" case — with dedup and cohort-list suggestion built in). Compile does not start until every referenced contact / list exists. |
| **Coordinator** (during compile) | preflight, before spawning a worker | Confirms `list_main` has a primary contact for `kind:"operator"` if the flow uses generic operator references. |
| **Planning owner** | during the compact compile context | The simple coding worker, or the reasoning planner for a complex flow, verifies every named-person `contact:<id>` ref and records any gap in section 2. |
| **Compile worker** | during artifact write | Embeds `validateContactRef` calls at `main()` entry for every contact-id argument; emits `target:{kind:"contact", id}` for every human send/notify/ask. |
| **Artifact at run time** | first action of `main()` | Verifies every contact-id input resolves to a live contact; fails fast with `code: "missing_contact"` if not. |
| **Operator at chat time** | when calling the flow | The caller agent runs `contacts_find` to map natural-language names ("dev", "carol") to contact ids BEFORE firing the entry point. If a name is ambiguous or missing, the agent asks the operator. |

## Tag-based selection (write to all admins, etc.)

For groups not named one by one:

```js
const admins = (await rt.contacts.find({
  listId: "list_main",
  filterTags: ["admin"],
})).contacts;
for (const admin of admins) {
  await rt.notify_human({ target: { kind: "contact", id: admin.id }, ... });
}
```

In FLOW.md, express the tag query directly:

```markdown
**NOTIFY** every `contact-list:list_main` member tagged `admin` of the booking.
```

The compiler emits the `rt.contacts.find` + loop pattern from the FLOW.md tag prose.

## When a contact is genuinely missing

The flow encountered a contact id that doesn't resolve at run time
(e.g. operator deleted it after the flow started). The artifact does
**not** auto-create. Two acceptable shapes:

1. **Fail fast** — `rt.result({ ok: false, code: "missing_contact", missing: [id] })`
   then `process.exit(1)`. Coordinator / chat surfaces the gap; operator
   adds the contact and reruns.
2. **Ask the operator** — `rt.ask_human({ target:{kind:"operator"}, goal: "Contact 'dev' was removed mid-campaign. Add a replacement contact, drop them from the campaign, or stop?" })`. Only do this if the flow can sensibly continue without the missing person (e.g. drop from invitee list).

Auto-creating contacts from inside a flow is forbidden — the operator
owns the directory.

## Load alongside

- [[contacts-system]] — mental model of the directory, lists, tags, channels, verification, primary status.
- [[contacts-manage]] — CRUD recipes the chat agent uses to add/edit
  contacts when the flow needs someone who isn't there yet.
- [[flowdown-compiler-credentials]] — same shape: credentials never go
  inline in the artifact either; the runtime resolves them from
  `manifest.bindings.credentials`.
