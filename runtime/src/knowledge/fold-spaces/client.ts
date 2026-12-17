/**
 * The HTTP client for Fold Spaces: search and file reads
 * for one endpoint, for whoever the token supplier's token belongs to.
 *
 * The client never learns where a token comes from. Today the supplier reads
 * a personal access token pasted for the source; on a hosted instance the
 * cloud plugin's platform client will supply the instance's own (operator,
 * 2026-11-12). Reads go to Fold's query part and writes to its control part,
 * which are two hosts.
 */

import { getGate, gateWidthFromEnv, type GateRunOptions } from "../../infra/request-gate.js";
import { retryAsync } from "../../infra/retry.js";
import { withTimeout } from "../../infra/timeout.js";
import {
  parseFoldSpacesErrorBody,
  parseFoldSpacesFileText,
  parseFoldSpacesSearchResults,
  parseFoldSpacesSpace,
  parseFoldSpacesSpaceList,
  type FoldSpacesFileText,
  type FoldSpacesListedSpace,
  type FoldSpacesSearchResults,
  type FoldSpacesSpace,
} from "./wire.js";

const REQUEST_TIMEOUT_MS = 30_000;
/** Every agent on the instance shares one token, and Fold allows a person 32
 *  requests at once, so the instance stays well inside that by itself. */
const CONCURRENCY_DEFAULT = 8;
/** A wait Fold asks for that is longer than this is the caller's to report. */
const MAX_RETRY_AFTER_MS = 10_000;
/** How many reads one file may take: past what any file needs at a read's
 *  most, so a bad answer cannot keep the loop going (Fold's own client's rule). */
const MAX_TEXT_READS = 64;

export type FoldSpacesTokenSupplier = () => Promise<string>;

export type FoldSpacesClientOptions = {
  queryUrl: string;
  token: FoldSpacesTokenSupplier; // secret-scan-ok: a field's type, no value
  /** Tests hand in a fake. */
  fetch?: typeof fetch;
};

/** A refusal or failure Fold Spaces answered with one of its stable codes. */
export class FoldSpacesError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly retryAfterMs: number | undefined;
  /** Whether the body was Fold's own refusal. False when something in front of
   *  Fold answered for it (a gateway's 502 for a function that ran out of time,
   *  a web page), and for a refusal this client made itself. */
  readonly foldAnswered: boolean;

  constructor(params: { status: number; code: string; detail: string; retryAfterMs?: number; foldAnswered?: boolean }) {
    super(`Fold Spaces answered ${params.code} (${params.status})${params.detail ? `: ${params.detail}` : ""}`);
    this.name = "FoldSpacesError";
    this.status = params.status;
    this.code = params.code;
    this.detail = params.detail;
    this.retryAfterMs = params.retryAfterMs;
    this.foldAnswered = params.foldAnswered ?? false;
  }
}

/** A file's path as URL segments. Encoding leaves `.` and `..` as they are
 *  and a URL collapses them, so a path holding one would reach another
 *  space's routes; such a path is refused here whatever the caller checked. */
export function encodeFoldSpacesPath(filePath: string): string {
  const segments = filePath.split("/");
  if (segments.some((part) => part === "" || part === "." || part === "..")) {
    throw new FoldSpacesError({ status: 400, code: "bad-request", detail: "the file path is not a path in a space" });
  }
  return segments.map(encodeURIComponent).join("/");
}

function retryAfterMs(response: Response): number | undefined {
  // A missing header is no wait named, not a wait of zero: `Number(null)` is 0.
  const header = response.headers.get("retry-after")?.trim();
  if (!header) {
    return undefined;
  }
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

/**
 * Fold's codes for the platform not answering a call's identity or access
 * check. Fold has already waited for the platform twice inside that call, so
 * asking again only repeats its waits: on mai (17 Nov 2026) one Fold account
 * add took 13.5 s, two of Fold's waits and the 2 s between them, to answer
 * `identity-unavailable` both times.
 */
const FOLD_WAITED_ALREADY: ReadonlySet<string> = new Set(["identity-unavailable", "access-unavailable"]);

function worthWaitingFor(error: unknown): error is FoldSpacesError {
  return (
    error instanceof FoldSpacesError &&
    (error.status === 429 || error.status === 503) &&
    error.retryAfterMs !== undefined &&
    error.retryAfterMs <= MAX_RETRY_AFTER_MS &&
    !FOLD_WAITED_ALREADY.has(error.code)
  );
}

export type FoldSpacesClient = {
  /** Every space the token's holder can use, which also proves the token.
   *  `gate.timeoutMs` ends the request, not only the wait for it. */
  listSpaces(gate?: GateRunOptions): Promise<FoldSpacesListedSpace[]>;
  /** The space's status, which also proves the token can see it: a space
   *  the caller cannot see answers `not-found`, never a refusal. */
  getSpace(space: string): Promise<FoldSpacesSpace>;
  search(
    space: string,
    body: { query: string; limit: number },
    gate?: GateRunOptions,
  ): Promise<FoldSpacesSearchResults>;
  /** The whole text of a file, or null when the space holds none at that
   *  path. A file longer than `maxBytes` is refused, never cut. */
  readFile(space: string, filePath: string, maxBytes: number): Promise<string | null>;
};

export function createFoldSpacesClient(options: FoldSpacesClientOptions): FoldSpacesClient {
  const queryUrl = options.queryUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const gate = getGate(
    `fold-spaces:${queryUrl}`,
    gateWidthFromEnv("PLAYER_ONE_FOLD_SPACES_CONCURRENCY", CONCURRENCY_DEFAULT),
  );

  async function send(method: string, path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
    const token = await options.token();
    if (!token) {
      throw new FoldSpacesError({ status: 401, code: "unauthorised", detail: "no token is stored for this source" });
    }
    const response = await fetchImpl(`${queryUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    const answer: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const refusal = parseFoldSpacesErrorBody(answer);
      throw new FoldSpacesError({
        status: response.status,
        code: refusal?.error ?? "internal",
        detail: refusal?.detail ?? "",
        retryAfterMs: retryAfterMs(response),
        foldAnswered: refusal !== null,
      });
    }
    return answer;
  }

  /** One call inside the endpoint's gate. When Fold says it is busy or the
   *  caller is over a limit and names a short wait, the call waits that long
   *  and asks once more, still holding its slot so the pressure stays off. */
  function call(method: string, path: string, body: unknown, gateOptions: GateRunOptions = {}): Promise<unknown> {
    return gate.run(gateOptions, (gateSignal) =>
      retryAsync(
        () =>
          withTimeout((signal) => send(method, path, body, signal), {
            timeoutMs: REQUEST_TIMEOUT_MS,
            signal: gateSignal,
            label: `Fold Spaces ${method}`,
          }),
        {
          attempts: 2,
          minDelayMs: 0,
          maxDelayMs: MAX_RETRY_AFTER_MS,
          shouldRetry: worthWaitingFor,
          retryAfterMs: (error) => (worthWaitingFor(error) ? error.retryAfterMs : undefined),
          label: "fold-spaces",
        },
      ),
    );
  }

  const spacePath = (space: string): string => `/v1/spaces/${encodeURIComponent(space)}`;

  async function readRange(space: string, encodedPath: string, query: string): Promise<FoldSpacesFileText | null> {
    try {
      return parseFoldSpacesFileText(await call("GET", `${spacePath(space)}/files/${encodedPath}${query}`, undefined));
    } catch (error) {
      if (error instanceof FoldSpacesError && error.code === "file-not-found") {
        return null;
      }
      throw error;
    }
  }

  return {
    async listSpaces(gateOptions) {
      return parseFoldSpacesSpaceList(await call("GET", "/v1/spaces", undefined, gateOptions));
    },
    async getSpace(space) {
      return parseFoldSpacesSpace(await call("GET", spacePath(space), undefined));
    },
    async search(space, body, gateOptions) {
      return parseFoldSpacesSearchResults(await call("POST", `${spacePath(space)}/search`, body, gateOptions));
    },
    async readFile(space, filePath, maxBytes) {
      const encodedPath = encodeFoldSpacesPath(filePath);
      const first = await readRange(space, encodedPath, "");
      if (!first) {
        return null;
      }
      const parts = [first.text];
      let bytes = Buffer.byteLength(first.text);
      let last = first;
      for (let reads = 1; last.truncated; reads++) {
        if (reads >= MAX_TEXT_READS || bytes > maxBytes) {
          throw new Error(`${filePath} is too large to read whole (over ${maxBytes} bytes)`);
        }
        // Later parts name the first part's revision, so a write between two
        // reads cannot splice two versions of the file together.
        const query = `?lineStart=${last.lineEnd + 1}&revision=${encodeURIComponent(first.revision)}`;
        const next = await readRange(space, encodedPath, query);
        if (!next) {
          throw new Error(`${filePath} went away while it was being read`);
        }
        parts.push(next.text);
        bytes += Buffer.byteLength(next.text);
        last = next;
      }
      if (bytes > maxBytes) {
        throw new Error(`${filePath} is too large to read whole (over ${maxBytes} bytes)`);
      }
      return parts.join("\n");
    },
  };
}
