/**
 * A 200 that did not come from the other instance's A2A endpoint.
 *
 * THE CASE THIS EXISTS FOR, MEASURED ON A REAL DEPLOYMENT. While an instance
 * behind Traefik is recreated, the docker provider briefly has no backend for
 * the gateway routers, so the priority-1 UI catch-all answers EVERYTHING with
 * `200 text/html` -- the single-page app's index. Not just the card: the
 * conversation's `POST /__a2a__/agent/<id>`, its SSE stream, and the pairing
 * POSTs. The second instance in this round hit it and reported it, and its own
 * readiness loop passed on that HTML because `curl -sf` accepts any 200.
 *
 * WHAT THAT ANSWER IS, AND WHAT IT IS NOT. It is not a protocol answer: the
 * peer's A2A handler never saw the request. It is not the peer refusing: the
 * peer was not asked. And it is not permanent: the window is one container
 * restart wide. So it belongs with the transport failures a caller RETRIES --
 * the same class as unreachable -- and never with a terminal `failed`, which
 * would tell a person their message did not arrive at the moment it is about
 * to start arriving again.
 *
 * WHY THE CHECK IS OURS RATHER THAN THE SDK'S. `@a2a-js/sdk` 1.1.0 does in
 * fact refuse both shapes today: the JSON-RPC arm throws out of
 * `response.json()` and the SSE arm checks the content type itself. Both
 * facts were measured against a real socket. Neither is ours, neither is
 * pinned by `sdk-pin.test.ts` (which pins the version), and the one that
 * matters fails in the worst direction if it ever relaxes: an SSE reader that
 * tolerated a non-event body would walk an HTML page, find no frames, and
 * hand the conversation layer a stream that ended cleanly with no terminal
 * state -- which reads as the peer accepting the message. So the media type
 * is judged HERE, before anything downstream reads the body.
 *
 * LENIENT ABOUT AN ABSENT HEADER, DELIBERATELY, AND BOTH HALVES ARE PINNED. A
 * missing `content-type` is not evidence of a proxy: it is a peer being
 * sloppy, and refusing it would newly break an instance that works today on
 * nothing but a guess. Nothing is lost by the leniency, because a body that is
 * not what the call expects still fails where it is read, and that failure
 * already classifies as the retryable class. The check bites only on a media
 * type that is PRESENT and is not one the call asked for.
 */

/** What a JSON-RPC call and an agent card are answered with. */
export const A2A_JSON_ANSWER = "application/json";
/** What a streaming call is answered with. */
export const A2A_EVENT_STREAM_ANSWER = "text/event-stream";

/**
 * A 2xx whose media type says something other than the peer's endpoint
 * answered.
 *
 * Its own type rather than a string, because every reader of it has to make
 * the same decision -- retry, do not parse, do not settle -- and a message
 * comparison is how that decision drifts apart between four callers.
 */
export class A2aWrongAnswerError extends Error {
  /** What came back, normalised. Never an address; a media type only. */
  readonly mediaType: string;
  /** What the call asked for. */
  readonly expected: readonly string[];
  readonly status: number;
  constructor(params: { mediaType: string; expected: readonly string[]; status: number }) {
    super(
      `the other instance answered ${params.mediaType} where ${params.expected.join(" or ")} was expected,` +
        " so something in front of it answered rather than its A2A endpoint;" +
        " a reverse proxy does this while the instance behind it restarts",
    );
    this.name = "A2aWrongAnswerError";
    this.mediaType = params.mediaType;
    this.expected = params.expected;
    this.status = params.status;
  }
}

/**
 * The media type out of a `content-type` header, or null when there is none.
 *
 * Parameters are dropped and the type is lower-cased, because `TEXT/HTML` and
 * `text/html; charset=utf-8` are the same answer and a comparison that could
 * tell them apart would be a comparison that misses one of them.
 */
export function readA2aAnswerMediaType(header: string | null | undefined): string | null {
  if (typeof header !== "string") {
    return null;
  }
  const type = header.split(";", 1)[0]?.trim().toLowerCase();
  return type ? type : null;
}

/** Is this what the call asked for? True when nothing was declared. */
export function a2aAnswerMediaTypeIsExpected(
  header: string | null | undefined,
  expected: readonly string[],
): boolean {
  const type = readA2aAnswerMediaType(header);
  return type === null || expected.includes(type);
}

/**
 * Refuse a 2xx that is not the kind of answer this call asked for.
 *
 * THE BODY IS CANCELLED BEFORE THE THROW, not left to a garbage collector: the
 * outbound guard releases its dispatcher when a body ends, errors or is
 * cancelled (`outbound-fetch.ts`), so a wrong answer that simply threw would
 * hold one connection per call for the whole of a peer's redeploy.
 *
 * Only a 2xx is judged. A 4xx is the peer deciding and a 5xx is something
 * breaking after it was asked; both already classify correctly on their status
 * alone, and reading a proxy's error page as a transport failure would weaken
 * the one case where a body genuinely is the peer's own reason.
 */
export function refuseA2aWrongAnswer(response: Response, expected: readonly string[]): void {
  if (!response.ok || a2aAnswerMediaTypeIsExpected(response.headers.get("content-type"), expected)) {
    return;
  }
  void response.body?.cancel().catch(() => {});
  throw new A2aWrongAnswerError({
    mediaType: readA2aAnswerMediaType(response.headers.get("content-type")) ?? "nothing",
    expected,
    status: response.status,
  });
}
