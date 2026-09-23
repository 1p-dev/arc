/**
 * `A2aTransport` over `@a2a-js/sdk`'s client. The half of the protocol that
 * leaves this instance.
 *
 * THE SIGNATURE SHIPS AS `fetchImpl`, NOT AS AN AUTH HANDLER. The SDK offers
 * `AuthenticationHandler.headers()`, which takes no arguments and therefore
 * cannot see the method, the URL or the body -- so it cannot produce an RFC
 * 9421 signature bound to any of them. `signed-fetch.ts` says this at length;
 * this module is the consumer that proves it, by handing
 * `createA2aSignedFetch` to the JSON-RPC transport factory.
 *
 * EVERY CALL BUILDS ITS OWN CLIENT OVER A CACHED CARD. The card costs an HTTP
 * round trip and changes rarely, so it is fetched once per grant and kept; the
 * `Client` around it is built per call, because the per-call fetch wrapper is
 * what observes the HTTP status, and a shared wrapper could not tell two
 * concurrent sends apart. Building a client from a card does no I/O.
 *
 * A LOST RESPONSE IS `uncertain`. `failure.ts` owns that rule. Nothing here
 * retries: a resend of a message the peer accepted duplicates a turn on another
 * machine, and the conversation layer reconciles against the peer's task state
 * instead.
 *
 * AND A 200 THAT IS NOT THE MEDIA TYPE THE CALL ASKED FOR IS NOT AN ANSWER AT
 * ALL. While a peer is redeployed its reverse proxy answers every path with the
 * single-page app's index, so the card, the JSON-RPC call and the SSE stream all
 * come back as `200 text/html`. Every fetch this transport builds refuses that
 * before its body is read (`answer-media-type.ts`), which is what stops an HTML
 * page ever being parsed as a protocol answer.
 *
 * CLOSED UNIONS FROM THE PEER DEFAULT-DENY. Every switch over a peer-supplied
 * discriminant -- the stream payload's `$case`, a task state -- ends in a
 * refusal or in `unknown`, never in a fall-through that reaches the queue.
 *
 * THE PROJECTION IS NOT APPLIED TO `text`, AND THAT IS NOT AN OMISSION.
 * `projectForPeer` guards records that were NOT written for a peer: a
 * transcript row, a system entry, a task state. `A2aOutboundMessage.text` is
 * text a local actor deliberately addressed to the peer, which `docs/access.md`
 * names as the thing that is allowed to cross ("only explicitly supplied
 * messages, attachments and job briefs"). Running it through the transcript arm
 * would also DROP a human's message, because that arm answers undefined for
 * anything that is not an assistant row. The caller is responsible for not
 * handing a raw transcript row to `send`; the projection is applied where the
 * records are, which is the server handler.
 *
 * REUSE. `createA2aSignedFetch` and `A2aGrantRevokedError` (01), the grant and
 * publication stores (01), `loadA2aInstanceIdentity` (01), `resolveA2aClientTarget`,
 * `classifyA2aCallFailure` and `refuseA2aWrongAnswer` beside this file, `writeEasyWireEnvelope` and
 * `readEasyWireEnvelope` (the wire module), `mapA2aSdkTaskStateName` and the
 * part readers (`sdk-mapping.ts`). New mechanism count: zero.
 */

import type { AgentCard, Message, StreamResponse, Task } from "@a2a-js/sdk";
import type { Client } from "@a2a-js/sdk/client";
import { A2A_EVENT_STREAM_ANSWER, A2A_JSON_ANSWER, refuseA2aWrongAnswer } from "../answer-media-type.js";
import type { A2aPublicTaskState } from "../conversation/task-state.js";
import { isTerminalA2aTaskState } from "../conversation/task-state.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { A2A_OUTBOUND_CAPS, type A2aOutboundCaps, type A2aOutboundDestination } from "../outbound-fetch.js";
import { A2aGrantRevokedError, createA2aSignedFetch } from "../signed-fetch.js";
import type { A2aWireChain } from "../wire/envelope.js";
import { readEasyWireEnvelope, writeEasyWireEnvelope } from "../wire/envelope.js";
import { writeA2aWireFileMetadata } from "../wire/file-metadata.js";
import { a2aTransferOfferPartJson } from "../wire/transfer-offer.js";
import { classifyA2aCallFailure, type A2aCallObservation } from "./failure.js";
import { loadA2aSdk, type A2aSdk } from "./sdk-load.js";
import { a2aSdkArtifact, a2aSdkPartsText, a2aSdkTaskArtifacts, mapA2aSdkTaskStateName } from "./sdk-mapping.js";
import { isA2aGrantStillUsable, resolveA2aClientTarget } from "./target.js";
import type { A2aInboundEvent, A2aOutboundFilePart, A2aOutboundMessage, A2aSendResult, A2aTransport } from "./types.js";

/**
 * A transport failure on a method whose return type cannot carry one.
 *
 * `fetchTask` answers `A2aTaskSnapshot | null`, and `null` means "the peer has
 * no such task" -- a fact a caller acts on by abandoning the task. A lost
 * connection is not that fact, so it is thrown rather than flattened into the
 * one value that would be read as an answer.
 */
export class A2aTransportCallError extends Error {
  readonly reason: string;
  constructor(reason: string, detail: string) {
    super(`a2a transport ${reason}: ${detail}`);
    this.name = "A2aTransportCallError";
    this.reason = reason;
  }
}

export type A2aSdkTransportDeps = {
  /** Only for a test or a lane wiring its own stack. Defaults to the real fetch. */
  fetchImpl?: typeof fetch;
  /**
   * The key every request is signed with. Defaults to this instance's own.
   *
   * Injected rather than imported for one reason: a test that stands the client
   * and the server up in ONE process shares one database, so the client has to
   * present a key that is not the instance's or the server correctly refuses it
   * as `self_peer`. Production passes nothing and gets the one instance
   * identity, which is the rule `identity.ts` exists to keep.
   */
  loadIdentity?: () => ReturnType<typeof loadA2aInstanceIdentity>;
  /**
   * The causal chain this message inherits, when the caller knows one.
   *
   * A FALLBACK, NOT THE AUTHORITY. `A2aOutboundMessage.chain` is where a
   * sender puts the hop it consumed against the conversation's durable row
   * (`store/contexts.ts`, `advanceA2aContextChain`), and the message wins when
   * it carries one. This hook remains for a caller that holds no row -- and
   * because the bound only works if SOMETHING supplies a chain: one that
   * restarted at hop 1 on every message would bound nothing at all, and two
   * instances would answer each other for ever, each reading "plenty left".
   */
  resolveOutboundChain?: (message: A2aOutboundMessage) => A2aWireChain | undefined;
  now?: () => number;
};

type CardCacheEntry = { cardUrl: string; card: AgentCard };

const cardCache = new Map<string, CardCacheEntry>();

/** Drop a cached card, so the next call rediscovers. For a test, and for a restart. */
export function forgetA2aPeerCard(grantId?: string): void {
  if (grantId === undefined) {
    cardCache.clear();
    return;
  }
  cardCache.delete(grantId);
}

/** A fetch that records what the peer answered, so a failure can be classified. */
function observingFetch(underlying: typeof fetch, observed: A2aCallObservation): typeof fetch {
  const observe = async function observe(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const response = await underlying(input as RequestInfo, init);
    observed.answered = true;
    observed.status = response.status;
    return response;
  };
  // `typeof fetch` carries `preconnect` in some lib typings; this wrapper has
  // nothing to warm ahead of the call it makes.
  return Object.assign(observe, { preconnect: () => {} });
}

function refusedResult(reason: A2aSendResult & { status: "refused" }): A2aSendResult {
  return reason;
}

/**
 * The peer's wire vocabulary as Easy's inbound events.
 *
 * Module-level and pure, not closed over a transport, so the closed-union rule
 * can be tested directly against frames the SDK itself built. `null` from
 * `a2aInboundFromStreamFrame` is the refusal: a payload case this build does
 * not know is a dialect it cannot read, and the one safe thing to do with an
 * unclassified frame is nothing.
 */

/**
 * One offered file as a part any A2A 1.0 client can read.
 *
 * THE `url` CONTENT CASE, WHICH IS A VALID `FileWithUri`, with `filename` and
 * `mediaType` beside it. The length, the digest and the content version go in
 * the part's own METADATA and never into `content`: the inline case is spelled
 * `bytes` and holds base64, so a number put there is a part a general client
 * tries to decode a file out of. `wire/file-metadata.ts` owns that bag and is
 * where the reasoning lives.
 *
 * Module-level and pure, so the shape can be asserted against the SDK's own
 * parser without standing a transport up.
 */
export function a2aOutboundFilePartJson(file: A2aOutboundFilePart): Record<string, unknown> {
  if ("offer" in file) {
    // A SET, which is one part however many files it holds. `wire/transfer-offer.ts` owns the shape.
    return a2aTransferOfferPartJson(file.offer);
  }
  return {
    filename: file.name,
    mediaType: file.mediaType,
    url: file.uri,
    metadata: writeA2aWireFileMetadata({ length: file.length, sha256: file.sha256 }),
  };
}

export function a2aStreamTaskState(sdk: A2aSdk, task: Task): A2aPublicTaskState {
  const state = task.status?.state;
  return typeof state === "number" ? mapA2aSdkTaskStateName(sdk.taskStateToJSON(state)) : "unknown";
}

export function a2aInboundFromMessage(sdk: A2aSdk, value: Message, fallbackContextId: string): A2aInboundEvent | null {
  void sdk;
  const peerMessageId = value.messageId;
  const peerContextId = value.contextId || fallbackContextId;
  if (!peerMessageId || !peerContextId) {
    return null;
  }
  return {
    kind: "message",
    peerMessageId,
    peerContextId,
    ...(value.taskId ? { peerTaskId: value.taskId } : {}),
    text: a2aSdkPartsText(value.parts),
    envelope: readEasyWireEnvelope(value.metadata),
  };
}

/**
 * One stream frame as zero or more inbound events, or a refusal.
 *
 * `null` is the refusal: the peer sent a payload case this build does not
 * know, which is a dialect it cannot read rather than a frame to skip.
 */
export function a2aInboundFromStreamFrame(
  sdk: A2aSdk,
  frame: StreamResponse,
  contextId: string,
): A2aInboundEvent[] | null {
  const payload = frame.payload;
  if (!payload) {
    return null;
  }
  switch (payload.$case) {
    case "message": {
      const event = a2aInboundFromMessage(sdk, payload.value, contextId);
      return event ? [event] : [];
    }
    case "task": {
      const task = payload.value;
      const events: A2aInboundEvent[] = [
        {
          kind: "task_status",
          peerTaskId: task.id,
          peerContextId: task.contextId || contextId,
          state: a2aStreamTaskState(sdk, task),
        },
      ];
      const carried = task.status?.message;
      if (carried) {
        const event = a2aInboundFromMessage(sdk, carried, task.contextId || contextId);
        if (event) {
          events.push(event);
        }
      }
      return events;
    }
    case "statusUpdate": {
      const update = payload.value;
      const state =
        typeof update.status?.state === "number"
          ? mapA2aSdkTaskStateName(sdk.taskStateToJSON(update.status.state))
          : "unknown";
      const events: A2aInboundEvent[] = [
        { kind: "task_status", peerTaskId: update.taskId, peerContextId: update.contextId || contextId, state },
      ];
      const carried = update.status?.message;
      if (carried) {
        const event = a2aInboundFromMessage(sdk, carried, update.contextId || contextId);
        if (event) {
          events.push(event);
        }
      }
      return events;
    }
    case "artifactUpdate": {
      const update = payload.value;
      const artifact = update.artifact;
      if (!artifact) {
        return [];
      }
      return [
        {
          kind: "task_artifact",
          peerTaskId: update.taskId,
          peerContextId: update.contextId || contextId,
          // THE SAME READER AS THE POLLED ARM. A streamed artifact and one read
          // back off a retained task are the same offer seen twice, and a
          // receiver that recovers a lost transfer through `fetchTask` has to
          // find the same uri, length, digest and version it was streamed.
          ...a2aSdkArtifact(artifact),
        },
      ];
    }
    default:
      // A peer-supplied discriminant this build does not know. Nothing safe
      // can be done with an unclassified frame, so it refuses.
      return null;
  }
}

/**
 * The SDK-backed transport.
 *
 * Built once and bound through `setA2aTransport`; it holds no per-conversation
 * state beyond the card cache, so a restart loses nothing that matters.
 */
export function createA2aSdkTransport(deps: A2aSdkTransportDeps = {}): A2aTransport {
  /**
   * THE DESTINATION IS THE APPROVED ONE, AND IT IS NOT A PASTE.
   *
   * `publication.cardUrl` was built at pairing from the origin this instance's
   * own person typed, and two people then read a ten-character code to each
   * other over it (`pairing/outgoing.ts`). So it carries a person's approval in
   * a stronger form than a paste does, and the guard is told so: a literal
   * loopback or private address may be reached, because that is exactly how two
   * instances on one box were paired in the first place.
   *
   * What that does NOT open is a resolution that has MOVED. The opening is for
   * a literal address in the approved origin; a stored NAME that now resolves
   * to a private address is refused, which is the rebinding case and is the
   * only way this path can be turned inward.
   */
  function destinationFor(cardUrl: string): A2aOutboundDestination {
    return { origin: cardUrl, personApprovedOrigin: true };
  }

  /**
   * @param expect the media types this call is answered with. A 2xx that
   * declares anything else is refused before its body is read, because it came
   * from something in front of the peer rather than from the peer's endpoint
   * (`answer-media-type.ts`).
   */
  async function signedFetchFor(
    grantId: string,
    cardUrl: string,
    caps: A2aOutboundCaps,
    observed: A2aCallObservation,
    expect: readonly string[],
  ): Promise<typeof fetch> {
    const identity = (deps.loadIdentity ?? loadA2aInstanceIdentity)();
    if (!identity.ok) {
      throw new A2aTransportCallError("identity_unavailable", identity.detail);
    }
    const base = deps.fetchImpl ?? fetch;
    const signed = createA2aSignedFetch({
      identity: identity.identity,
      // Re-asked before EVERY request, not once per conversation: a revocation
      // has to stop the next call of an exchange already under way.
      assertGrantUsable: () => isA2aGrantStillUsable(grantId),
      destination: destinationFor(cardUrl),
      caps,
      fetchImpl: observingFetch(base, observed),
      ...(deps.now ? { now: deps.now } : {}),
    });
    // OUTSIDE THE GUARD, so the body being cancelled releases the guard's own
    // dispatcher; inside it, a refused answer would hold a connection for the
    // whole of a peer's redeploy. The observation is still taken, because a
    // wrong answer IS an answer and the classifier reads the status.
    return async function answeringFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const response = await signed(input as RequestInfo, init);
      refuseA2aWrongAnswer(response, expect);
      return response;
    };
  }

  async function clientFor(
    sdk: A2aSdk,
    grantId: string,
    cardUrl: string,
    caps: A2aOutboundCaps,
    observed: A2aCallObservation,
  ): Promise<Client> {
    // ONE FETCH FOR BOTH SHAPES THE RPC ENDPOINT ANSWERS IN. The SDK builds a
    // single transport and uses it for the unary calls and for the streams, so
    // the expectation here is the union; the card's resolver below is narrower
    // because a card is never an event stream.
    const signedFetch = await signedFetchFor(grantId, cardUrl, caps, observed, [
      A2A_JSON_ANSWER,
      A2A_EVENT_STREAM_ANSWER,
    ]);
    const factory = new sdk.ClientFactory({
      transports: [new sdk.JsonRpcTransportFactory({ fetchImpl: signedFetch })],
      // THE CARD GOES THROUGH THE SAME FETCH AS EVERYTHING ELSE. The SDK's
      // resolver falls back to the GLOBAL fetch when it is given none
      // (`DefaultAgentCardResolver.fetchImpl`), which would take discovery off
      // the guard, off the proxy an instance may sit behind, past the
      // per-request grant recheck, and out of sight of the failure classifier
      // -- four properties every other request on this transport has.
      //
      // ON THE UNARY CAPS WHATEVER THE CALL IS. A card is a small document
      // fetched once per grant, and giving it the stream's twelve-minute
      // deadline because the call that triggered it happens to be a stream
      // would hand a hostile peer twelve minutes of this instance's attention
      // for a GET.
      cardResolver: new sdk.DefaultAgentCardResolver({
        fetchImpl: await signedFetchFor(grantId, cardUrl, A2A_OUTBOUND_CAPS.unary, observed, [A2A_JSON_ANSWER]),
      }),
    });
    const cached = cardCache.get(grantId);
    if (cached && cached.cardUrl === cardUrl) {
      return await factory.createFromAgentCard(cached.card);
    }
    // An empty path means "this URL is the card", which is what a share URL is.
    const client = await factory.createFromUrl(cardUrl, "");
    cardCache.set(grantId, { cardUrl, card: await client.getAgentCard() });
    return client;
  }

  function outboundMessageJson(sdk: A2aSdk, message: A2aOutboundMessage): Message {
    // The message's own chain wins. It is the one the sender advanced against
    // the conversation's durable row, so it is the hop that was actually
    // consumed; the hook stays for a caller that has no row to advance and is
    // the fallback rather than the authority.
    const chain = message.chain ?? deps.resolveOutboundChain?.(message);
    return sdk.Message.fromJSON({
      messageId: message.correlation.messageId,
      contextId: message.correlation.peerContextId,
      ...(message.peerTaskId ? { taskId: message.peerTaskId } : {}),
      role: "ROLE_USER",
      // A message that is files and no words carries no text part: an empty one is a part that says nothing.
      parts: [...(message.text ? [{ text: message.text }] : []), ...(message.files ?? []).map(a2aOutboundFilePartJson)],
      metadata: writeEasyWireEnvelope({
        author: message.author,
        contextId: message.correlation.peerContextId,
        ...(chain ? { chain } : {}),
        // A DELIVERY FACT RIDING THE EXISTING EXCHANGE, which is the ruling's
        // whole point: no new route, and nothing inferred from an HTTP transfer
        // finishing. `writeEasyWireEnvelope` is the one writer of this bag, so
        // the receipt is a MEMBER of the envelope and is versioned with it.
        ...(message.receipt ? { receipt: message.receipt } : {}),
        // The same for an invitation to join a chat: a member of the envelope,
        // never a word of the text.
        ...(message.join ? { join: message.join } : {}),
      }),
    });
  }

  /**
   * The send's `configuration`, with the late-reply address when there is one.
   *
   * THE STANDARD FIELD, so a host that is not Easy reads it as what it is and
   * one that predates it ignores it. `taskId` stays empty, which is what the
   * SDK's own note asks of a configuration that rides a send.
   */
  function sendConfiguration(
    message: A2aOutboundMessage,
    extra?: { returnImmediately: true },
  ): Record<string, unknown> {
    return {
      acceptedOutputModes: ["text/plain"],
      ...extra,
      ...(message.replyPokeUrl ? { taskPushNotificationConfig: { url: message.replyPokeUrl } } : {}),
    };
  }

  function sendResultFrom(sdk: A2aSdk, value: Message | Task, correlation: A2aOutboundMessage): A2aSendResult {
    if ("messageId" in value && value.messageId) {
      return {
        status: "accepted",
        peerMessageId: value.messageId,
        ...(value.taskId ? { peerTaskId: value.taskId } : {}),
      };
    }
    const task = value as Task;
    return {
      status: "accepted",
      ...(task.id ? { peerTaskId: task.id } : correlation.peerTaskId ? { peerTaskId: correlation.peerTaskId } : {}),
      taskState: a2aStreamTaskState(sdk, task),
    };
  }

  /**
   * A structured A2A error means the peer ANSWERED and said no.
   *
   * It has to be asked before the HTTP classifier, because a JSON-RPC refusal
   * travels inside a 200 and the classifier would read that as "a response came
   * back and it was not a 4xx", which is the uncertain arm. Reporting a
   * deliberate refusal as uncertain would leave a caller reconciling for ever
   * against a task the peer never created.
   */
  function peerAnswerRefusal(sdk: A2aSdk, error: unknown): string | null {
    return error instanceof sdk.A2AError ? `${error.name}: ${error.message}` : null;
  }

  function failureToSendResult(sdk: A2aSdk | null, error: unknown, observed: A2aCallObservation): A2aSendResult {
    if (error instanceof A2aGrantRevokedError) {
      return refusedResult({ status: "refused", reason: "grant_not_usable", detail: error.message });
    }
    if (error instanceof A2aTransportCallError) {
      return refusedResult({ status: "refused", reason: "peer_unreachable", detail: error.message });
    }
    const answered = sdk ? peerAnswerRefusal(sdk, error) : null;
    if (answered) {
      return refusedResult({ status: "refused", reason: "peer_refused", detail: answered });
    }
    const classified = classifyA2aCallFailure(error, observed);
    return classified.kind === "refused"
      ? refusedResult({ status: "refused", reason: classified.reason, detail: classified.detail })
      : { status: "uncertain", detail: classified.detail };
  }

  /**
   * Drive one SSE stream to its end and report what it said.
   *
   * ONE READER FOR BOTH STREAMING METHODS. `sendMessageStream` and
   * `resubscribeTask` differ only in how the stream is opened -- one carries a
   * message and one names a task -- and everything after that is the same
   * closed-union walk, the same last-seen bookkeeping and the same rule about a
   * broken connection. A second copy would be the place the default-deny rule
   * quietly stopped applying to one of them.
   *
   * THE LAST STATE IS REPORTED, AND IT IS THE HALF THE CALLER DECIDES ON. A
   * stream that ends with no terminal state is a stream that did not finish --
   * the host hit its deadline and deliberately sent nothing terminal, or the
   * connection went -- and the conversation layer reconciles rather than
   * reporting the exchange as done. That distinction is invisible in the
   * `accepted` status alone, which is why it is carried beside it.
   */
  async function consumeStream(params: {
    sdk: A2aSdk;
    correlation: A2aOutboundMessage["correlation"];
    startingTaskId?: string;
    observed: A2aCallObservation;
    onEvent: (event: A2aInboundEvent) => void;
    open: () => Promise<AsyncIterable<StreamResponse>>;
  }): Promise<A2aSendResult> {
    const sdk = params.sdk;
    let seenAny = false;
    let lastTaskId: string | undefined = params.startingTaskId;
    let lastState: A2aPublicTaskState | undefined;
    const answer = (): A2aSendResult => ({
      status: "accepted",
      ...(lastTaskId ? { peerTaskId: lastTaskId } : {}),
      ...(lastState ? { taskState: lastState } : {}),
    });
    try {
      for await (const frame of await params.open()) {
        const events = a2aInboundFromStreamFrame(sdk, frame, params.correlation.peerContextId);
        if (events === null) {
          return {
            status: "refused",
            reason: "wire_version_unsupported",
            detail: "the peer sent a stream payload this build cannot classify",
          };
        }
        for (const event of events) {
          seenAny = true;
          if (event.kind === "task_status") {
            lastTaskId = event.peerTaskId;
            lastState = event.state;
          } else if (event.peerTaskId) {
            lastTaskId = event.peerTaskId;
          }
          params.onEvent(event);
        }
      }
      return answer();
    } catch (error) {
      forgetA2aPeerCard(params.correlation.grantId);
      if (seenAny) {
        // Events arrived, so acceptance is not in doubt; what was lost is the
        // rest of the stream, and the caller can tell because the last state it
        // is handed is not a terminal one.
        return answer();
      }
      return failureToSendResult(sdk, error, params.observed);
    }
  }

  return {
    // THE ONE TRANSPORT THAT REALLY CARRIES THEM. Declared rather than assumed,
    // so a double written for a conversation case refuses a file send instead of
    // quietly posting a message with its attachment missing.
    carriesFiles: true,
    async send(message) {
      const resolution = resolveA2aClientTarget(message.correlation.grantId);
      if (!resolution.ok) {
        return { status: "refused", reason: resolution.reason, detail: resolution.detail };
      }
      const observed: A2aCallObservation = { answered: false };
      const loadedSdk = await loadA2aSdk();
      try {
        const sdk = loadedSdk;
        const client = await clientFor(
          sdk,
          message.correlation.grantId,
          resolution.target.cardUrl,
          A2A_OUTBOUND_CAPS.unary,
          observed,
        );
        const result = await client.sendMessage(
          sdk.SendMessageRequest.fromJSON({
            message: sdk.Message.toJSON(outboundMessageJson(sdk, message)),
            configuration: sendConfiguration(message, { returnImmediately: true }),
          }),
        );
        return sendResultFrom(sdk, result, message);
      } catch (error) {
        forgetA2aPeerCard(message.correlation.grantId);
        return failureToSendResult(loadedSdk, error, observed);
      }
    },

    async stream(message, onEvent) {
      const resolution = resolveA2aClientTarget(message.correlation.grantId);
      if (!resolution.ok) {
        return { status: "refused", reason: resolution.reason, detail: resolution.detail };
      }
      const observed: A2aCallObservation = { answered: false };
      const loadedSdk = await loadA2aSdk();
      return await consumeStream({
        sdk: loadedSdk,
        correlation: message.correlation,
        startingTaskId: message.peerTaskId,
        observed,
        onEvent,
        open: async () => {
          const sdk = loadedSdk;
          const client = await clientFor(
            sdk,
            message.correlation.grantId,
            resolution.target.cardUrl,
            A2A_OUTBOUND_CAPS.stream,
            observed,
          );
          return client.sendMessageStream(
            sdk.SendMessageRequest.fromJSON({
              message: sdk.Message.toJSON(outboundMessageJson(sdk, message)),
              configuration: sendConfiguration(message),
            }),
          );
        },
      });
    },

    async resubscribe(params, onEvent) {
      const resolution = resolveA2aClientTarget(params.correlation.grantId);
      if (!resolution.ok) {
        return { status: "refused", reason: resolution.reason, detail: resolution.detail };
      }
      const observed: A2aCallObservation = { answered: false };
      const loadedSdk = await loadA2aSdk();
      return await consumeStream({
        sdk: loadedSdk,
        correlation: params.correlation,
        startingTaskId: params.peerTaskId,
        observed,
        onEvent,
        // NOTHING IS SENT. `resubscribeTask` names a task the peer already has,
        // so there is no message, no envelope and no hop: a reconnect cannot
        // duplicate a turn on the other machine, which is the whole reason the
        // conversation layer reconciles with this rather than by resending.
        open: async () => {
          const sdk = loadedSdk;
          // THE STREAM CAPS, because this IS a stream. It sends nothing, but
          // what comes back is the same long-lived SSE the live exchange
          // reads, from the same host watching the same conversation for the
          // same ten minutes -- so a reconnect given the unary deadline would
          // be cut at thirty seconds every time and read as the peer having
          // gone away.
          const client = await clientFor(
            sdk,
            params.correlation.grantId,
            resolution.target.cardUrl,
            A2A_OUTBOUND_CAPS.stream,
            observed,
          );
          return client.resubscribeTask(sdk.SubscribeToTaskRequest.fromJSON({ tenant: "", id: params.peerTaskId }));
        },
      });
    },

    async cancel(params) {
      const resolution = resolveA2aClientTarget(params.correlation.grantId);
      if (!resolution.ok) {
        return { status: "refused", reason: resolution.reason, detail: resolution.detail };
      }
      const observed: A2aCallObservation = { answered: false };
      const sdk = await loadA2aSdk();
      try {
        const client = await clientFor(
          sdk,
          params.correlation.grantId,
          resolution.target.cardUrl,
          A2A_OUTBOUND_CAPS.unary,
          observed,
        );
        const task = await client.cancelTask({ tenant: "", id: params.peerTaskId, metadata: undefined });
        const state = a2aStreamTaskState(sdk, task);
        // A requested cancellation is not a terminal success
        // (`docs/conversations.md`): only a state the peer reports as terminal
        // settles it, and a completion that beat us settles it just as much.
        return isTerminalA2aTaskState(state) ? { status: "settled", state } : { status: "requested", state };
      } catch (error) {
        forgetA2aPeerCard(params.correlation.grantId);
        if (error instanceof A2aGrantRevokedError) {
          return { status: "refused", reason: "grant_not_usable", detail: error.message };
        }
        const answered = peerAnswerRefusal(sdk, error);
        if (answered) {
          return { status: "refused", reason: "peer_refused", detail: answered };
        }
        const classified = classifyA2aCallFailure(error, observed);
        return classified.kind === "refused"
          ? { status: "refused", reason: classified.reason, detail: classified.detail }
          : // A request that left and whose answer was lost. Saying
            // `peer_unreachable` here said the opposite of what is known.
            { status: "uncertain", detail: classified.detail };
      }
    },

    async fetchTask(params) {
      const resolution = resolveA2aClientTarget(params.correlation.grantId);
      if (!resolution.ok) {
        return { status: "unavailable", reason: resolution.reason, detail: resolution.detail };
      }
      const observed: A2aCallObservation = { answered: false };
      const sdk = await loadA2aSdk();
      try {
        const client = await clientFor(
          sdk,
          params.correlation.grantId,
          resolution.target.cardUrl,
          A2A_OUTBOUND_CAPS.unary,
          observed,
        );
        // `historyLength: 0` asks the peer for no messages at all: this instance
        // keeps its own transcript and must not pull the peer's.
        const task = await client.getTask({ tenant: "", id: params.peerTaskId, historyLength: 0 });
        const artifacts = a2aSdkTaskArtifacts(task);
        return {
          status: "found",
          task: {
            peerTaskId: task.id || params.peerTaskId,
            peerContextId: task.contextId || params.correlation.peerContextId,
            state: a2aStreamTaskState(sdk, task),
            // Only when the peer reported some. An empty array and "the peer
            // said none" read the same, and a receiver recovering a transfer
            // must not read "none reported" as "the offer is withdrawn".
            ...(artifacts.length > 0 ? { artifacts } : {}),
          },
        };
      } catch (error) {
        forgetA2aPeerCard(params.correlation.grantId);
        if (error instanceof sdk.TaskNotFoundError) {
          // The peer answered, and its answer was "there is no such task".
          // That is a fact, and it is the only thing `absent` means here.
          return { status: "absent" };
        }
        if (error instanceof A2aGrantRevokedError) {
          return { status: "unavailable", reason: "grant_not_usable", detail: error.message };
        }
        const answered = peerAnswerRefusal(sdk, error);
        if (answered) {
          return { status: "unavailable", reason: "peer_refused", detail: answered };
        }
        const classified = classifyA2aCallFailure(error, observed);
        return classified.kind === "refused"
          ? { status: "unavailable", reason: classified.reason, detail: classified.detail }
          : { status: "unavailable", reason: "uncertain", detail: classified.detail };
      }
    },
  };
}
