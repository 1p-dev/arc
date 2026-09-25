/**
 * What the peer ACTUALLY received, captured at the route rather than in the UI.
 *
 * A privacy claim read off a transcript is a claim about rendering. The only
 * evidence that nothing private crossed is the bytes that crossed, so the
 * paired e2e puts this in front of the hosting instance and asserts on what it
 * recorded: no reasoning, no tool calls or results, no system entries, no
 * team-chat guidance, no local operator guidance.
 *
 * WHY IT CAN SIT IN THE PATH AT ALL. The RFC 9421 signature covers
 * `@authority`, and the receiving side refuses a request reconstructed at an
 * origin it does not answer for. So this is not a man in the middle: the
 * hosting instance is told THIS is its public URL, the share link a person
 * pastes therefore names it, and the peer signs for it. The proxy forwards
 * every header unchanged, `host` included, which is what keeps the signature
 * verifiable on the other side.
 *
 * IT MUST NOT BUFFER THE RESPONSE. The reply to a message is an SSE stream that
 * stays open while the host agent takes its turn; a proxy that collected the
 * body before forwarding it would hold the answer until the stream closed and
 * turn every round trip into a timeout. The response is piped.
 *
 * IT MUST SURVIVE EITHER SIDE DYING MID-STREAM. The restart journey kills an
 * instance with SIGKILL while a file is crossing this proxy. A socket error on
 * any of the four streams with no listener would be thrown in the TEST
 * process and end every case in it, so each one has a listener, and the
 * response is piped with `pipeline`, which tears both ends down together.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream";

export type RecordedRequest = {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  atMs: number;
};

export type RecordingProxy = {
  url: string;
  port: number;
  requests: RecordedRequest[];
  /** The instance to forward to, set once it has booted and taken its port. */
  setTarget: (target: string) => void;
  /** Every recorded body whose path starts with this prefix. */
  bodiesFor: (pathPrefix: string) => string[];
  stop: () => Promise<void>;
};

/**
 * Listen on a free port and forward everything to `target`.
 *
 * The target is set AFTER the instance boots, because the instance has to be
 * told this proxy's URL at spawn -- a child's environment is fixed when it
 * starts, and the public URL is what the share link and every signature are
 * built from. A request arriving before the target is set is refused with a
 * 503 rather than queued: a test that has not wired itself up should fail
 * loudly and not mysteriously hang.
 */
export async function startRecordingProxy(): Promise<RecordingProxy> {
  const requests: RecordedRequest[] = [];
  let target: string | undefined;

  const server = http.createServer((req, res) => {
    // A peer that dies mid-request is the case, not a fault of the proxy.
    req.on("error", () => {});
    res.on("error", () => {});
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body,
        atMs: Date.now(),
      });
      if (!target) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("recording proxy has no target yet");
        return;
      }
      const upstream = new URL(req.url ?? "/", target);
      const forwarded = http.request(
        {
          hostname: upstream.hostname,
          port: upstream.port,
          path: `${upstream.pathname}${upstream.search}`,
          method: req.method,
          // Unchanged, `host` included: the signature covers the authority the
          // peer addressed, and rewriting it here would make every signed
          // request fail verification for a reason no test could read.
          headers: req.headers,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          pipeline(upstreamRes, res, () => {
            // Either end went away; `pipeline` has already destroyed the other.
          });
        },
      );
      forwarded.on("error", (error: Error) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
        }
        res.end(`recording proxy upstream error: ${error.message}`);
      });
      if (body) {
        forwarded.write(body);
      }
      forwarded.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    setTarget: (next: string) => {
      target = next;
    },
    bodiesFor: (pathPrefix: string) =>
      requests.filter((request) => request.path.startsWith(pathPrefix)).map((request) => request.body),
    stop: async () => {
      // A kept-alive connection from an instance would otherwise hold `close` open.
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
