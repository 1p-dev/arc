# @1p-dev/web-sdk

Talk to a Player One agent through its public link, from a browser, Node 20+, Deno or a worker. It wraps the official [`@a2a-js/sdk`](https://github.com/a2aproject/a2a-js) JSON-RPC client (the same version the Player One runtime uses) and adds what a Player One link offers beyond plain A2A: a conversation that survives a reload, the caller declaration, who answered, and typed refusals.

It is the base SDK only. There is no user interface.

## Install

It isn't published to npm yet. To use it, build it from this folder.

## Example

```ts
import { connectAgent } from "@1p-dev/web-sdk";

const agent = await connectAgent("https://agents.example.com/__a2a__/open/<token>");
for await (const event of agent.stream("Do you ship to Spain?")) {
  if (event.type === "text") console.log(`${event.author?.name ?? "Agent"}: ${event.text}`);
}
```

`agent.send(text)` does the same and returns the whole answer at once.

## What it does

- `connectAgent(link, options?)` reads the agent card at the link (the link is the card's URL) and checks it. Nothing is sent to the agent until the first message.
- `send(text)` returns a `Reply`: `text`, `author` (`{ kind, name }`, when the reply says who answered), `state` and `conversationId`.
- `stream(text)` yields `{ type: "text" }` events as the agent writes each message, then one `{ type: "final", reply }`.
- The conversation id the server issues is remembered, so a reload continues the conversation. `reset()` forgets it and the next message starts a new one. `conversationId()` returns it.
- `resume()` picks up an answer that a dropped stream or a reload left behind. It yields nothing when no answer is open.
- `cancel()` stops the answer being written.

## Options

| Option            | Default                                    | What it does                                                                                                                                  |
| ----------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`         | `localStorage` when it works, else memory  | Where the conversation is remembered. Anything with `getItem`, `setItem` and `removeItem` works, synchronous or returning promises.           |
| `caller`          | `"person"`                                 | Who is talking, `"person"` or `"agent"`. Sent on every message as `metadata["player-one.caller"]`. It only decides how the operator's contact list files you. |
| `fetch`           | the global `fetch`                         | The `fetch` to use, for tests or a runtime without one.                                                                                       |
| `conversationKey` | none                                       | Keeps several conversations with one link on one page apart.                                                                                  |
| `visitorId`       | `true`                                     | Sends a random 128-bit id, kept per Player One instance, as `metadata["player-one.visitor"]`, so the operator's contact list keeps one contact for you across conversations. It is a key, never a credential: it cannot open or continue a conversation. `false` turns it off. |

## Errors

Every failure is an `PlayerOneAgentError` with a `code`. The server's words are used as they are.

| Class                       | `code`                                                                                                  | When                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `LimitReachedError`         | `conversation_turn_limit`, `daily_allowance`, `too_many_messages`, `too_many_streams`, `too_many_conversations`, `message_too_large`, `duplicate_message` | A limit on the link was met, or the message was refused as it stands: over about 30 KB of text, or an id already used in the conversation. `notice` holds the words to show the person. Nothing was taken, and the conversation is kept. |
| `LinkUnavailableError`      | `unknown_open_publication`                                                                              | The link is suspended, rotated, closed or never existed. The server gives one answer for all four on purpose. |
| `ConversationNotFoundError` | `task_not_found`                                                                                        | The conversation this client holds is not there for it any more. Call `reset()` and start again.             |
| `NetworkError`              | `network`, `http_error`                                                                                 | The link could not be reached, the connection dropped (try `resume()`), or a proxy answered with an error.   |
| `PlayerOneAgentError`            | `method_not_allowed`, `body_too_large`, `malformed_body`, `not_implemented`, `wrong_origin`, `stream_failed`, `protocol_error`, `invalid_card`, `invalid_response` | Anything else the link or the protocol can say. `status` and `reason` add detail where there is some.        |

A caller's own `AbortSignal` rejects with the usual `AbortError`.

## What it does not do

- Files. A public link carries text only.
- Any user interface.
- Push notifications, task lists or an extended card. A public link offers none of them.

## Development

```sh
npm test            # vitest, with an injected fetch
npm run typecheck   # the core without Node types, then the tests
npm run size        # what a browser app pays for connectAgent
```

The end-to-end test against a real Player One instance is `runtime/test/a2a/web-sdk-journey.e2e.test.ts`.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
