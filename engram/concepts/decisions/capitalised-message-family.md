---
created: 2026-08-21
updated: 2026-08-21
---
# The capitalised message family and the drop-reason vocabulary

A small decision with a wide surface, shipped in v0.3.165. Every sentence a chat user or an operator reads about why a model was not used is a **complete, capitalised sentence composed by the layer that knows what happened**, not a fragment assembled from a cause code at the render site.

## The vocabulary

Drop reasons carry both a machine code and one owned label:

| reason | what the user reads |
|---|---|
| `provider_disabled` | "Switched off by you" |
| `operator_ignored` | "You've ignored <model>" |
| provider off, sticky form | "Its provider is switched off" |
| agent policy | "Not allowed for this agent" |
| catalogue miss | "Not in the model catalogue" |
| `provider_not_connected` | recorded, not announced |

The intent reasons form a ladder consumed by `displacement.ts`; automatic reasons keep recovery framing. `formatRouteDropReason` owns the labels and `displacement.ts` owns the sentences.

## Why it is a rule and not a style preference

The two prose emitters that predated the ladder both keyed on `cause` alone. When `provider_disabled` joined `operator_intent` as a second reason under the same cause, both emitters kept printing "you've ignored X" for a switched-off provider. The structured data was correct throughout; only the composed prose was wrong, and it was wrong in two places because two surfaces each composed their own.

**One owner per sentence.** A surface renders a verdict; it does not re-derive one, and it does not build a sentence out of a code.

## Gotchas

- Capitalisation is load-bearing here only in that it marks a complete sentence. The older lowercase, em-dashed form ("Serving from X - you've ignored Y") was pinned byte for byte by a test, which had to be rewritten rather than deleted when the sentence changed.
- Rows written before this landed have no `detail`. The UI falls back to `"<reason>: <model>"`, which is truthful ("Switched off by you: openai-codex/gpt-5.6-terra") rather than the hard-coded "you've ignored".
- Context-overflow copy is in the same family and the same owner: the impossible-fit sentence (friendly model, window and size when known, what to do), the generic overflow line, and the channel recovery line.

## Related

- [Displacement cards](routing-displacement-cards.md)
- [The availability precedence ladder](availability-precedence-ladder.md)
