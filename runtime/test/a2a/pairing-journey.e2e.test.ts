/**
 * Two instances pair, and one of them ends it.
 *
 * Author: lane `{01}` (section 01, A2A identity and pairing). The harness --
 * `easy-instance.ts`, `startEasyInstancePair` -- is lane `{07}`'s and is used
 * here unchanged.
 *
 * This is the acceptance line for section 01 read literally: "two isolated
 * runtimes can perform actual human pairing and revocation and yield an
 * authorized imported dispatch target". Everything below goes through real
 * processes, real HTTP between them, real RFC 9421 signatures and the operator
 * RPCs a person's UI would call. Nothing is stubbed; the only thing standing in
 * for a human is the test reading the code out of one instance and typing it
 * into the other, which is exactly what the two people do.
 *
 * WHY `boot: "full"`. The minimal boot sets `VITEST=1` in the child, and the
 * runtime answers `:memory:` for `easy.db` under that flag, so every A2A row
 * would live and die inside one process. It also skips about forty side
 * systems, and the A2A HTTP route is installed by the core registrations among
 * them. Full boot costs a great deal more time and is the honest choice here.
 *
 * WHAT IS NOT PROVEN. `dispatchable` is false throughout and asserted false:
 * section 02 owns the adapter that would make an imported agent reachable, and
 * an import that claimed otherwise before that exists would be a lie the roster
 * tells. The revocation case proves the grant is gone by making the signed
 * request a real peer would make, before and after, and reading both answers --
 * on the OWNER's side. The requester's own roster does not learn of it, because
 * nothing in section 01 tells it; that is asserted too, as the limitation it
 * is.
 */

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeA2aPairingCode } from "../../src/a2a/pairing-code.js";
import { signA2aRequest } from "../../src/a2a/request-auth.js";
import { startEasyInstancePair, type EasyInstancePair } from "./easy-instance.js";

/** Two full boots plus a pairing. Generous, and still bounded. */
const SUITE_TIMEOUT_MS = 10 * 60 * 1000;

type PublishResult = { publication: { publicationId: string; hostAgentId: string }; shareUrl: string };
type RequestResult = { request: { requestId: string } };
type CodeResult = { code: string };
type ClaimResult = { state: string; imported?: { localAgentId: string; grantId: string; dispatchable: boolean } };
type ImportedList = { imported: Array<{ localAgentId: string; dispatchable: boolean; reason?: string }> };
type PairList = { requests: Array<{ requestId: string; direction: string; holdsCode: boolean }> };
type ApproveResult = { grant: { grantId: string; state: string; direction: string } };

let pair: EasyInstancePair;

beforeAll(async () => {
  pair = await startEasyInstancePair({
    boot: "full",
    startTimeoutMs: SUITE_TIMEOUT_MS,
    // A restart must not outlive the fixture. By default the runtime restarts
    // by respawning itself with a FRESH PID and exiting, so the harness then
    // SIGKILLs a pid that is already gone while the successor keeps the port:
    // an orphan gateway per instance and a `port is still held` teardown.
    // In-process keeps the child the fixture started.
    env: { EASY_NO_RESPAWN: "1" },
  });

  // Both instances go down, are told not to restart themselves, and come back.
  //
  // WHY. A first full boot provisions the default agents and syncs skills, and
  // both of those WRITE the config; the watcher answers a `plugins` change with
  // a gateway restart. `/healthz` is up long before that lands, so the fixture
  // hands back an instance that drops its listener a minute later -- which the
  // peer on the other side sees as a bare `ECONNREFUSED` to an address that
  // answered a moment earlier. Stopping both first is the only moment at which
  // nothing else is writing these files; `writeInstanceConfig` writes them the
  // same way, and the instance that reads it is not running.
  //
  // ALPHA also has to know the address BETA will reach it at, because the
  // signature covers `@authority` and the receiving side refuses anything it
  // does not answer for. Its port is only known once it has booted and a
  // child's environment is fixed at spawn, so this second boot is where it can
  // be told. BETA needs none: it only sends in this journey.
  await Promise.all([pair.alpha.stop({ keepHome: true }), pair.beta.stop({ keepHome: true })]);
  await Promise.all([pair.alpha, pair.beta].map(async (instance) => await hotReloadOnly(instance.configPath)));
  pair.alpha.env.EASY_GATEWAY_PUBLIC_URL = pair.alpha.httpUrl;
  await Promise.all([
    pair.alpha.restart({ startTimeoutMs: SUITE_TIMEOUT_MS }),
    pair.beta.restart({ startTimeoutMs: SUITE_TIMEOUT_MS }),
  ]);
  await Promise.all([waitForProvisionedAgents(pair.alpha), waitForProvisionedAgents(pair.beta)]);
}, SUITE_TIMEOUT_MS);

/**
 * `gateway.reload.mode: "hot"`, merged into an instance's config on disk.
 *
 * Hot and not off. Off would stop the restart and stop everything else with it:
 * the boot's own writes would never reach the running config, and the agents
 * provisioning creates would be invisible to the process that created them.
 * Hot applies what it can in place and ignores what would need a restart, which
 * is exactly the pair of answers this test wants.
 */
async function hotReloadOnly(configPath: string): Promise<void> {
  const config = JSON.parse(await readFile(configPath, "utf8")) as {
    gateway?: { reload?: { mode?: string } };
  };
  config.gateway = { ...config.gateway, reload: { ...config.gateway?.reload, mode: "hot" } };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

/**
 * Wait until the instance has the agents a full boot provisions.
 *
 * `/healthz`, which the fixture waits for, comes up well before provisioning
 * has written them, so an instance can be "ready" and answer `unknown_agent`
 * for the agent a test is about to name. Nothing here is being tested; this is
 * the boot finishing.
 *
 * AND IT WAITS FOR `general`, NOT FOR `main`. `main` is not an agent on a fresh
 * home: `listAgentIds` answers `[main]` while `agents.list` is EMPTY, through
 * the default-id fallback, and the moment provisioning writes the real list
 * `main` stops being in it. A test that waits for `main` is therefore satisfied
 * by the fallback and then publishes into the provisioned list, which is the
 * race this used to lose about half the time.
 */
const PROVISIONED_AGENT_ID = "general";

async function waitForProvisionedAgents(instance: EasyInstancePair["alpha"]): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const roster = await instance.rpc<{ agents: Array<{ id: string }> }>("agents.list", {});
    if (roster.agents.some((agent) => agent.id === PROVISIONED_AGENT_ID)) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `${instance.name} never provisioned ${PROVISIONED_AGENT_ID}; it has ${roster.agents.map((agent) => agent.id).join(", ")}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

afterAll(async () => {
  // The pair's own stop, not one instance then the other: it stops both even
  // when the first throws, and a full-boot gateway left behind holds a port and
  // most of a gigabyte.
  await pair?.stop();
});

describe("two instances pair through their people", () => {
  it(
    "publishes, pairs on a spoken code, registers an import, and revokes",
    async () => {
      const { alpha, beta } = pair;

      // --- ALPHA publishes one of its agents -------------------------------
      const published = await alpha.rpc<PublishResult>("a2a.publish", {
        agentId: PROVISIONED_AGENT_ID,
        displayName: "Alpha general",
      });
      expect(published.shareUrl).toContain("/__a2a__/agent/");
      expect(published.publication.hostAgentId).toBe(PROVISIONED_AGENT_ID);

      // Publishing grants nothing. Nobody has access to it yet.
      const beforePairing = await alpha.rpc<{ grants: unknown[] }>("a2a.peer.list", {});
      expect(beforePairing.grants).toEqual([]);

      // Control, and it earns its place: when BETA cannot reach ALPHA the only
      // question worth asking first is whether ALPHA is listening at all, and a
      // gateway that restarts itself mid-test answers this one with a connect
      // refusal from a process that was healthy a second ago. 400 is the route
      // refusing an unsigned body, which is a reply, which is all this asks.
      const probe = await fetch(`${alpha.httpUrl}/__a2a__/pair/request`, { method: "POST", body: "{}" });
      expect([400, 401, 405, 413].includes(probe.status), `probe got ${probe.status}`).toBe(true);

      // --- BETA asks, from the URL a person pasted -------------------------
      const requested = await beta.rpc<RequestResult>("a2a.pair.request", {
        url: published.shareUrl,
        label: "alpha",
      });
      expect(requested.request.requestId).toBeTruthy();

      // Still nothing granted on either side: a request is not an approval.
      expect((await alpha.rpc<{ grants: unknown[] }>("a2a.peer.list", {})).grants).toEqual([]);
      expect((await beta.rpc<ImportedList>("a2a.imported.list", {})).imported).toEqual([]);

      // --- BETA's person reads the code out --------------------------------
      const code = await beta.rpc<CodeResult>("a2a.pair.code", { requestId: requested.request.requestId });
      expect(normalizeA2aPairingCode(code.code)).toBeTruthy();

      // The code is on BETA's row and never on ALPHA's: the owner holds only a
      // commitment to it, which is what makes the spoken exchange meaningful.
      const alphaPending = await alpha.rpc<PairList>("a2a.pair.list", {});
      expect(alphaPending.requests).toHaveLength(1);
      expect(alphaPending.requests[0]!.direction).toBe("export");
      expect(alphaPending.requests[0]!.holdsCode).toBe(false);
      const betaPending = await beta.rpc<PairList>("a2a.pair.list", {});
      expect(betaPending.requests[0]!.holdsCode).toBe(true);

      // A wrong code costs an attempt and grants nothing.
      await expect(
        alpha.rpc("a2a.pair.approve", { requestId: alphaPending.requests[0]!.requestId, code: "ZZZZZ-ZZZZZ" }),
      ).rejects.toThrow(/invalid_code/);
      expect((await alpha.rpc<{ grants: unknown[] }>("a2a.peer.list", {})).grants).toEqual([]);

      // --- ALPHA's person types it in --------------------------------------
      const approved = await alpha.rpc<ApproveResult>("a2a.pair.approve", {
        requestId: alphaPending.requests[0]!.requestId,
        code: code.code,
      });
      expect(approved.grant).toMatchObject({ direction: "export", state: "active" });

      // --- BETA claims and gets a roster row -------------------------------
      const claimed = await beta.rpc<ClaimResult>("a2a.pair.claim", { requestId: requested.request.requestId });
      expect(claimed.state).toBe("approved");
      expect(claimed.imported?.localAgentId).toBeTruthy();

      const imported = await beta.rpc<ImportedList>("a2a.imported.list", {});
      expect(imported.imported).toHaveLength(1);
      // Registered and rostered, and NOT dispatchable: the grant authorises it,
      // and section 02 owns the adapter that would carry a turn. Until that
      // exists the roster says `no_transport` rather than claiming a reach it
      // does not have.
      expect(imported.imported[0]!.dispatchable).toBe(false);
      expect(imported.imported[0]!.reason).toBe("no_transport");

      // It really is in the canonical registration, as an `a2a` agent.
      const roster = await beta.rpc<{ agents: Array<{ id: string; executionKind?: string }> }>("agents.list", {});
      const row = roster.agents.find((agent) => agent.id === claimed.imported!.localAgentId);
      expect(row?.executionKind).toBe("a2a");

      // The claim consumes the request, so a second one is refused -- and the
      // part that matters is what it does NOT do: a double click on a page that
      // stayed open produces no second roster row.
      await expect(beta.rpc("a2a.pair.claim", { requestId: requested.request.requestId })).rejects.toThrow(
        /unknown_request/,
      );
      expect((await beta.rpc<ImportedList>("a2a.imported.list", {})).imported).toHaveLength(1);

      // --- ALPHA revokes, and BETA's next signed request is refused --------
      // The control first: the same signed call, made before the revocation,
      // is answered. Without it a refusal afterwards proves nothing.
      const before = await signedPairingStatus({
        alphaHttpUrl: alpha.httpUrl,
        beta,
        requestId: requested.request.requestId,
      });
      expect(before.state).toBe("approved");

      await alpha.rpc("a2a.grant.revoke", { grantId: approved.grant.grantId });

      const refusal = await signedPairingStatus({
        alphaHttpUrl: alpha.httpUrl,
        beta,
        requestId: requested.request.requestId,
      });
      // The peer is still authenticated -- its key is unchanged, and the call is
      // answered rather than rejected -- and it gets `unknown`, which is what a
      // revoked grant looks like from outside: the owner does not distinguish
      // revoked from expired from never-there.
      expect(refusal.state).toBe("unknown");

      // ALPHA's own view is the unambiguous one, and it is an operator's view.
      const alphaGrants = await alpha.rpc<{ grants: Array<{ grantId: string; state: string }> }>("a2a.peer.list", {});
      expect(alphaGrants.grants.find((grant) => grant.grantId === approved.grant.grantId)?.state).toBe("revoked");

      // BETA's roster row survives, still not dispatchable -- and still reads
      // `no_transport` rather than `grant_revoked`. THAT IS THE TRUTH TODAY AND
      // IT IS A LIMITATION: nothing in section 01 tells a requester that an
      // owner ended a grant. It learns on its next real request, and the thing
      // that makes one is section 02's transport. A roster row that changed to
      // `grant_revoked` here would be reporting a fact this instance has not
      // been told.
      const afterRevoke = await beta.rpc<ImportedList>("a2a.imported.list", {});
      expect(afterRevoke.imported).toHaveLength(1);
      expect(afterRevoke.imported[0]!.dispatchable).toBe(false);
      expect(afterRevoke.imported[0]!.reason).toBe("no_transport");
    },
    SUITE_TIMEOUT_MS,
  );
});

/**
 * The signed status call a peer makes, built here rather than through BETA's
 * RPC so the assertion is about ALPHA's route and not about BETA's client.
 *
 * It reads BETA's own identity file, which is the same key BETA signed the
 * pairing with, so this is the real peer speaking and not a stand-in.
 */
async function signedPairingStatus(params: {
  alphaHttpUrl: string;
  beta: EasyInstancePair["beta"];
  requestId: string;
}): Promise<{ state: string }> {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const identity = JSON.parse(
    readFileSync(join(params.beta.stateDir, "a2a", "identity.json"), "utf8"),
  ) as { publicKeyPem: string; privateKeyPem: string; keyId: string };
  const { publicKeyRawBase64UrlFromPem } = await import("../../src/infra/device-identity.js");
  const publicKey = publicKeyRawBase64UrlFromPem(identity.publicKeyPem);

  const url = `${params.alphaHttpUrl}/__a2a__/pair/status`;
  const body = JSON.stringify({ publicKey, requestId: params.requestId });
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body,
    keyId: identity.keyId,
    privateKeyPem: identity.privateKeyPem,
    nonce: randomUUID(),
  });
  const response = await fetch(url, { method: "POST", headers, body });
  expect(response.ok, `status call refused: ${response.status} ${await response.clone().text()}`).toBe(true);
  return (await response.json()) as { state: string };
}
