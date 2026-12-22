# The OpenAI WebSocket stream sends every message added since the last response

**Date:** 2026-11-12. Found by the compaction-call lane (an internal note, "Found, not fixed").

## The bug

`createOpenAIWebSocketStreamFn` (`runtime/src/agents/openai-ws-stream.ts`) chains each request after the first to the previous response and sends only what is new. It took "what is new" to be the tool results in `context.messages.slice(lastContextLength)` and dropped everything else. A user message steered in mid-turn after tool results (pi-agent-core appends steering messages before the next model call) was never sent on that transport, so the model never saw it. OpenAI direct with a stored API key is the only route on this stream.

## The fix

`incrementalInputItems(messages, sentLength, model)`: the message at `lastContextLength` must be the reply the server holds (an assistant message), and every message after it is converted with `convertMessagesToInputItems` and sent chained, whatever its role: tool results, a steered user message, a user message after a reply with no tool calls. When the slice does not start with exactly one assistant message (the history was rewritten under the chain, or a second assistant message follows the one the server holds), or converts to nothing, the request goes out whole with no `previous_response_id`, as `5914d81354` made every non-incremental send.

## Not covered

The chain is keyed by length only. A transform that rewrites earlier messages without changing their count would still be sent incrementally on top of the server's copy; nothing in the attempt does that mid-turn today, and the chain lives one attempt.

## Tests

`openai-ws-stream.test.ts`, "what a request on the chain sends": a steered message after tool results is sent with them, chained; a message after a reply with no tool calls is sent chained; a rewritten history and a second reply each go out whole and unchained. `openai-ws-stream.compaction-call.test.ts`'s whole-request case now uses a rewritten history.

## Live check

On OpenAI direct with an API key (WebSocket): steer a message into a turn while a tool runs, and the model's next reply answers it. With debug logging on, the gateway log shows `[ws-stream] ... incremental send (N new items)`, N counting the tool results and the message.
