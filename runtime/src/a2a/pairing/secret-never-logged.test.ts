/**
 * THE PAIRING CODE NEVER REACHES A LOG, A REFUSAL OR A NOTICE, read off the
 * logger itself, over the real route and both real halves of a pairing.
 *
 * Under pairing wire 4 the code is a bearer secret for ten minutes: whoever
 * holds it and the link can be connected in the friend's place. It is rendered
 * in exactly one place, the asking side's copy box, and what is pinned here is
 * every OTHER place a string can leak to from the modules that touch it: the
 * journal, the refusals handed back to callers and peers, the typed notices
 * written into a person's chat, and the owner's database.
 *
 * THE SEAM IS `registerLogTransport` (`logging/logger.ts`): a production API,
 * called with every record the file logger is handed, whatever subsystem wrote
 * it. NOT the console: subsystem console logging is off under vitest, so a
 * console capture is an empty string, and every "this is absent" assertion
 * passes against an empty string while proving nothing.
 *
 * SO THE ABSENCE HAS A PRESENCE BEFORE IT. The capture is shown to hold this
 * feature's own lines, from the route that handled these very requests, before
 * it is searched for what it must not hold; and the notices are shown to have
 * been written. A logger built before the transport was registered would not
 * deliver to it, and that would read exactly like a clean log.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import { resetA2aPairingDecoysForTests } from "../http/pairing-decoy.js";
import { a2aHttpHandler, resetA2aPairingRateLimitForTests } from "../http/pairing-route.js";
import { formatA2aPairingSecret, generateA2aPairingSecret, normalizeA2aPairingSecret } from "../pairing-code.js";
import { signA2aRequest } from "../request-auth.js";
import { ensureSelfA2aPeer } from "../service.js";
import { mintA2aShareToken } from "../share-token.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { db } from "../store/rows.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import { approveIncomingPairingRequest } from "./incoming.js";
import { setA2aPairingNoticeSinkForTests } from "./notices.js";
import {
  claimOutgoingPairingRequest,
  pollOutgoingPairingRequest,
  readOutgoingPairingCode,
  startOutgoingPairingRequest,
} from "./outgoing.js";
import { honestA2aOwner } from "./pairing.test-helpers.js";
import type { A2aPeerPairingTransport } from "./peer-client.js";
import { a2aPairingProof } from "./proof.js";

const HUMAN: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const AGENT: A2aPairingCaller = { kind: "agent" };

let logDirectory: string;
let unregister: () => void;
const records: string[] = [];
const captured = (): string => records.join("\n");

let server: http.Server;
let origin: string;
let env: A2aTestEnvironment;
let previousPublicUrl: string | undefined;

beforeAll(async () => {
  // BEFORE the first line any module on this path writes: a sub-logger takes
  // its transports from the base logger when it is built, which is on its
  // first line.
  logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-pairing-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDirectory, "gateway.log") });
  unregister = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
  server = http.createServer((req, res) => {
    void a2aHttpHandler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the route server did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  unregister();
  resetLogger();
  fs.rmSync(logDirectory, { recursive: true, force: true });
});

beforeEach(() => {
  records.length = 0;
  resetA2aPairingRateLimitForTests();
  resetA2aPairingDecoysForTests();
  env = createA2aTestEnvironment("a2a-pairing-log-");
  previousPublicUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = origin;
});

afterEach(() => {
  if (previousPublicUrl === undefined) {
    delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  } else {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = previousPublicUrl;
  }
  env.dispose();
});

async function post(route: string, keys: ReturnType<typeof createA2aTestKeys>, body: Record<string, unknown>) {
  const url = `${origin}${route}`;
  const raw = JSON.stringify(body);
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body: raw,
    keyId: keys.keyId,
    privateKeyPem: keys.privateKeyPem,
  });
  const response = await fetch(url, { method: "POST", headers, body: raw });
  return { status: response.status, text: await response.text() };
}

/** Every spelling of a code a careless line could carry. */
function spellingsOf(secret: string): string[] {
  const bare = normalizeA2aPairingSecret(secret) ?? secret;
  return [bare, formatA2aPairingSecret(bare), bare.toLowerCase(), formatA2aPairingSecret(bare).toLowerCase()];
}

describe("the pairing code", () => {
  it("is in no log line, no peer's answer, no refusal, no notice and no row on the OWNER's side", async () => {
    const notices: string[] = [];
    const unhook = setA2aPairingNoticeSinkForTests((notice) => notices.push(JSON.stringify(notice)));
    const answers: string[] = [];
    const entered: string[] = [];
    try {
      const self = await ensureSelfA2aPeer();
      if (!self.ok) {
        throw new Error("the test instance has no identity");
      }
      const shareToken = mintA2aShareToken();
      await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "researcher", shareToken });
      const asker = createA2aTestKeys();

      // Two lines this route writes whatever happens, so the capture below is
      // known to hear it: a refusal with a detail, and a decoy.
      answers.push(
        (await post("/__a2a__/pair/request", asker, { v: 3, publicKey: asker.publicKey, shareToken })).text,
        (
          await post("/__a2a__/pair/request", asker, {
            v: A2A_PAIRING_WIRE_VERSION,
            publicKey: asker.publicKey,
            shareToken: mintA2aShareToken(),
          })
        ).text,
      );

      // The asking side's two calls, over the socket.
      const requested = await post("/__a2a__/pair/request", asker, {
        v: A2A_PAIRING_WIRE_VERSION,
        publicKey: asker.publicKey,
        shareToken,
        label: "a friend",
        returnOrigin: "https://asking.example",
      });
      answers.push(requested.text);
      const reply = JSON.parse(requested.text) as { requestId: string; peerPublicKey: string; hostAgentId: string };
      const secret = generateA2aPairingSecret();
      answers.push(
        (
          await post("/__a2a__/pair/prove", asker, {
            v: A2A_PAIRING_WIRE_VERSION,
            publicKey: asker.publicKey,
            requestId: reply.requestId,
            shareToken,
            proof: a2aPairingProof({
              secret,
              transcript: {
                role: "requester",
                wireVersion: A2A_PAIRING_WIRE_VERSION,
                requesterPublicKey: asker.publicKey,
                ownerPublicKey: reply.peerPublicKey,
                requestId: reply.requestId,
                shareToken,
                hostAgentId: reply.hostAgentId,
                returnOrigin: "https://asking.example",
              },
            }),
          })
        ).text,
      );

      // The owner's person enters a WRONG code (theirs to keep private too),
      // an agent tries the right one, and then the person enters it.
      const wrong = generateA2aPairingSecret();
      entered.push(wrong, secret);
      answers.push(
        JSON.stringify(await approveIncomingPairingRequest({ requestId: reply.requestId, code: wrong, caller: HUMAN })),
        JSON.stringify(
          await approveIncomingPairingRequest({ requestId: reply.requestId, code: secret, caller: AGENT }),
        ),
      );
      const approved = await approveIncomingPairingRequest({
        requestId: reply.requestId,
        code: formatA2aPairingSecret(secret),
        caller: HUMAN,
      });
      expect(approved.ok).toBe(true);
      answers.push(JSON.stringify(approved));
      answers.push(
        (
          await post("/__a2a__/pair/status", asker, {
            v: A2A_PAIRING_WIRE_VERSION,
            publicKey: asker.publicKey,
            requestId: reply.requestId,
            shareToken,
          })
        ).text,
      );
      expect(answers.at(-1)).toContain('"approved"');

      // THE OWNER'S DATABASE, whole: every column of every pairing row.
      const rows = JSON.stringify(db().prepare("SELECT * FROM a2a_pairing_requests").all());
      expect(rows).toContain(reply.requestId);
      for (const spelling of entered.flatMap(spellingsOf)) {
        expect(rows).not.toContain(spelling);
      }
    } finally {
      unhook();
    }

    // THE PRESENCE. This route's own lines, about these very requests.
    expect(captured()).toContain("a2a pairing refused: unsupported_wire_version");
    expect(captured()).toContain("a2a pairing decoy");
    expect(notices.some((notice) => notice.includes('"requested"'))).toBe(true);
    expect(notices.some((notice) => notice.includes('"approved"'))).toBe(true);

    // THE ABSENCE.
    for (const spelling of entered.flatMap(spellingsOf)) {
      expect(captured()).not.toContain(spelling);
      expect(answers.join("\n")).not.toContain(spelling);
      expect(notices.join("\n")).not.toContain(spelling);
    }
  });

  it("is in no log line, no refusal and no notice on the ASKING side, whatever answers the link", async () => {
    const notices: string[] = [];
    const unhook = setA2aPairingNoticeSinkForTests((notice) => notices.push(JSON.stringify(notice)));
    const answers: string[] = [];
    const shown: string[] = [];
    try {
      // A genuine pairing, to the end...
      const owner = honestA2aOwner({ keys: createA2aTestKeys() });
      const genuine = await startOutgoingPairingRequest({
        url: `https://acme.example/__a2a__/share/${"g".repeat(43)}`,
        caller: AGENT,
        transport: owner.transport,
      });
      if (!genuine.ok) {
        throw new Error("the genuine request was refused");
      }
      answers.push(JSON.stringify(genuine));
      const code = readOutgoingPairingCode({ requestId: genuine.request.requestId, caller: AGENT });
      if (!code.ok) {
        throw new Error("no code to show");
      }
      shown.push(code.code);
      expect(owner.enter(code.code)).toBe(true);
      answers.push(
        JSON.stringify(
          await pollOutgoingPairingRequest({
            requestId: genuine.request.requestId,
            caller: HUMAN,
            transport: owner.transport,
          }),
        ),
        JSON.stringify(
          await claimOutgoingPairingRequest({
            requestId: genuine.request.requestId,
            caller: AGENT,
            transport: owner.transport,
          }),
        ),
      );

      // ...and a link that leads somewhere else, refused until the request dies.
      const forger = createA2aTestKeys();
      const forged: A2aPeerPairingTransport = {
        requestPairing: async () => ({
          ok: true,
          reply: {
            v: A2A_PAIRING_WIRE_VERSION,
            requestId: "forged-request",
            expiresAtMs: Date.now() + 600_000,
            peerPublicKey: forger.publicKey,
            hostAgentId: "researcher",
          },
        }),
        provePairing: async () => ({ ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } }),
        pollPairing: async () => ({
          ok: true,
          reply: {
            v: A2A_PAIRING_WIRE_VERSION,
            state: "approved",
            peerPublicKey: forger.publicKey,
            hostAgentId: "researcher",
          },
        }),
      };
      const attacked = await startOutgoingPairingRequest({
        url: `https://forged.example/__a2a__/share/${"f".repeat(43)}`,
        caller: AGENT,
        transport: forged,
      });
      if (!attacked.ok) {
        throw new Error("the forged request was refused before it began");
      }
      const attackedCode = readOutgoingPairingCode({ requestId: attacked.request.requestId, caller: AGENT });
      shown.push(attackedCode.ok ? attackedCode.code : "");
      for (let miss = 0; miss < 6; miss += 1) {
        answers.push(
          JSON.stringify(
            await claimOutgoingPairingRequest({
              requestId: attacked.request.requestId,
              caller: AGENT,
              transport: forged,
            }),
          ),
        );
      }
      expect(answers.join("\n")).toContain("peer_unproven_ended");
    } finally {
      unhook();
    }

    // THE PRESENCE. The asking half writes no log line of its own, so the
    // capture is shown to be listening with one written here, through the same
    // subsystem logger the pairing route uses.
    createSubsystemLogger("a2a-pairing").info("a2a pairing log control line");
    expect(captured()).toContain("a2a pairing log control line");
    // And the asking side's notices were written, so the sink hears it.
    expect(notices.filter((notice) => notice.includes('"requested"'))).toHaveLength(2);
    expect(notices.some((notice) => notice.includes('"approved"'))).toBe(true);
    expect(shown.filter(Boolean)).toHaveLength(2);

    // THE ABSENCE. The one place the code came out is the reader the copy box
    // is fed from, which is not among these.
    for (const spelling of shown.flatMap(spellingsOf)) {
      expect(captured()).not.toContain(spelling);
      expect(answers.join("\n")).not.toContain(spelling);
      expect(notices.join("\n")).not.toContain(spelling);
    }
  });
});
