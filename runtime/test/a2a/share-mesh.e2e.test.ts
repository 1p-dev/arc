/**
 * Sharing files between three real instances, end to end, under the sends
 * model (private-repo/1p/plans/shared-documents/details/lane-e2e.md, "The journey"; README.md D1
 * to D30; LOG.md's rulings).
 *
 * `mesh-a` owns the share; `mesh-b` and `mesh-c` join it by link, each behind
 * a recording proxy, so every request any instance makes to B or C is
 * recorded (finding 32). No instance is paired with another: roster members
 * are not peers (D3). One mesh for the whole file; the cases run in order and
 * each starts from what its predecessor recorded in `journey`, so a red case
 * reads as its own failure and the ones after it fail at once instead of
 * timing out. A case acts, waits for its end state and records it before its
 * details are checked, and the details are `expect.soft`: a wrong detail fails
 * its case and the run goes on, so one CI run reports every finding. Only a
 * missing precondition, a refused step or an end state that never comes stops
 * a case.
 *
 * What the journey proves: a link is asked for and only the owner's person
 * lets anyone in; the signed roster reaches everyone; the owner's copy lands
 * in each joiner's incoming folder and the join wakes it once; a send goes
 * member to member, silently, with its note, hashes and diff, and writes
 * nobody's copy; nothing runs until the operator chooses (Wake now) or Always
 * says so for that sender in that share, at most once a minute; the sync check
 * tells diverged from matching and a fetch brings only what a member last
 * sent (finding 7); a removed member is refused by everyone; a second share
 * in the same chat is sealed from the first (finding 11); nothing typed in
 * the owner's chat, or said in its reply, reaches another instance (finding
 * 32); an ended share stops everything after it and its link answers like no
 * link (D1).
 *
 * Every arrival from a member is asserted on the model's copy carrying that
 * member's foreign-agent marker (finding 5), built by core's own
 * `shareMemberModelMarker`, never spelled.
 *
 * THE COST. Three full boots at once, two shares, about sixteen turns and one
 * deliberate minute of waiting (case 6). Runs in CI under `with_e2e=yes`
 * (D21); the restart proof is `share-mesh-restart.e2e.test.ts`.
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ROUTE_PREFIX } from "../../src/instance-transfer/contract.js";
import { SHARE_WAKE_ANYONE } from "../../src/sharing/files/wake-cards.js";
import { shareTag, sharePeerId } from "../../src/sharing/paths.js";
import { SHARE_JOIN_PATH_PREFIX, SHARES_RPC_METHODS, type ShareView } from "../../src/sharing/types.js";
import { type Workspace, agentWorkspace, readRows, playerOneDb, sha256, until } from "./file-transfer-steps.js";
import { recordRunLine } from "./instance-process.js";
import { PROVISIONED_AGENT_ID } from "./pairing-steps.js";
import { personRpc } from "./person-client.js";
import { startRecordingProxy } from "./recording-proxy.js";
import {
  type ChatRow,
  type FormedShare,
  type MeshMember,
  type OwnedShare,
  type ScanHit,
  type ShareMesh,
  approveRequest,
  askToJoin,
  bodyOf,
  capturedText,
  capturesOf,
  chatRows,
  chatShares,
  chatBudgetRow,
  chatWakeRows,
  entriesOfType,
  expectedIncoming,
  fileShaAt,
  findInCaptures,
  findInInstance,
  findInProxy,
  folderListing,
  foreignMarker,
  identityOf,
  joinLinkAnswer,
  makeFilesShare,
  memberVerbUrl,
  outboxSnapshotPath,
  peerKeyIds,
  pendingRequests,
  personTypes,
  postSigned,
  requestFrom,
  requestRows,
  rosterRows,
  rowText,
  scriptTurn,
  sendRows,
  sendsList,
  shareBellRows,
  shareLogTail,
  shareRows,
  shareSets,
  shareToolAnswers,
  shareViewOn,
  signerKeyIdOf,
  startShareMesh,
  tokenOf,
  unknownLinkLike,
  viewMemberFor,
  waitForAssistantRow,
  waitForFormed,
  workspaceFileSha,
  writeAsPerson,
} from "./share-mesh.js";

const SUITE_TIMEOUT_MS = 40 * 60 * 1000;
const CASE_TIMEOUT_MS = 12 * 60 * 1000;
/** A step that crosses the wire. */
const WIRE_MS = 4 * 60 * 1000;
/** A turn, which may queue behind a busy full boot. */
const TURN_MS = 6 * 60 * 1000;

const A = "mesh-a";
const B = "mesh-b";
const C = "mesh-c";
const FILENAME = "agreement.md";
const RUN = randomUUID().slice(0, 8);
/** The owner's folders: only the basename may cross (D4), so these appear on no other instance (case 11). */
const FOLDER_1 = `deals-${RUN}`;
const FOLDER_2 = `other-${RUN}`;
/** Typed in the owner's share chat, and said back in its reply: they must reach no member (finding 32). */
const CHAT_NONCE = `chat-secret-${randomUUID()}`;
const REPLY_NONCE = `reply-secret-${randomUUID()}`;

const CLAUSE_4 = "Clause 4: payment within 30 days of delivery.";
const DOC_V1 = [
  "# Agreement",
  "",
  "Clause 1: the parties.",
  "Clause 2: the goods.",
  "Clause 3: delivery.",
  CLAUSE_4,
  "Clause 5: law.",
  "",
].join("\n");
const DOC_B1 = DOC_V1.replace(CLAUSE_4, "Clause 4: payment within 14 days of delivery.");
const DOC_A2 = DOC_V1.replace("Clause 5: law.", "Clause 5: law.\nClause 6: notices go to the addresses above.");
const DOC_B7 = `${DOC_B1}Clause 9: a line B never sends.\n`;
const DOC_C7 = `${DOC_A2}Clause 8: a line of C's own.\n`;
const DOC_SHARE_2 = "# Side letter\n\nOnly for share two.\n";
const DOC_B_SHARE_2 = "# Side letter\n\nOnly for share two, as B reads it.\n";
const NOTE_B3 = "B shortened the payment term to 14 days.";
const NOTE_A5 = "A added a notices clause.";
const WORDS_A1 = `A's first words to C, ${randomUUID().slice(0, 8)}`;
const WORDS_A2 = `A's second words to C, ${randomUUID().slice(0, 8)}`;
const WORDS_B_SHARE_1 = `B's words on share one, ${randomUUID().slice(0, 8)}`;
const WORDS_B_SHARE_2 = `B's words on share two, ${randomUUID().slice(0, 8)}`;

let mesh: ShareMesh;
let a: MeshMember;
let b: MeshMember;
let c: MeshMember;
let anyCaseFailed = false;

/** What each case leaves for the next. A case that finds its predecessor's entry missing fails by name. */
const journey: {
  owned?: OwnedShare;
  liveLinkBody?: string;
  formed?: FormedShare;
  workspaces?: Record<string, Workspace>;
  copyPath?: Record<string, string>;
  send3?: string;
  send5?: string;
  alwaysOn?: boolean;
  fetched?: string;
  removed?: { send8: string; setOnC: string; cProxyAfterRemoval: number };
  hold?: { held: () => number; release: () => void };
  released?: boolean;
  formed2?: FormedShare;
} = {};

/** Ids in a stable order, for comparing two sets of them. */
function byText(left: string | undefined, right: string | undefined): number {
  return (left ?? "").localeCompare(right ?? "");
}

function need<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) {
    throw new Error(`precondition: ${what} is not recorded; the case that makes it did not finish`);
  }
  return value;
}

function timeline(line: string): void {
  recordRunLine(`[share-mesh] ${line}`);
}

async function markerOn(receiver: MeshMember, shareId: string, sender: MeshMember): Promise<string> {
  const view = need(await shareViewOn(receiver, shareId), `${receiver.name}'s view of ${shareId}`);
  return foreignMarker(shareId, need(viewMemberFor(view, sender), `${sender.name} on ${receiver.name}'s roster`));
}

function remotePeerRows(rows: ChatRow[]): ChatRow[] {
  return rows.filter((row) => row.provenance?.kind === "remote_peer" && row.provenance.sourceChannel === "share");
}

/** The tool's last answers in a chat, newest last, parsed. */
async function toolAnswers(member: MeshMember, sessionKey: string): Promise<Array<Record<string, unknown>>> {
  return shareToolAnswers(await chatRows(member, sessionKey));
}

function hex64(): string {
  return (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 64);
}

/**
 * A send announcement as a member's runtime writes it, for the hostile rows,
 * signed by the test with that member's real key: everything a runtime would
 * check is well formed unless the row says otherwise.
 */
function forgedSend(params: {
  filename: string;
  rosterNumber: number;
  manifestOrigin: string;
  size?: number;
  newDocument?: boolean;
}): Record<string, unknown> & { sendId: string } {
  const setId = hex64();
  const size = params.size ?? 10;
  return {
    v: 1,
    kind: "send",
    rosterNumber: params.rosterNumber,
    sendId: randomUUID(),
    filename: params.filename,
    newDocument: params.newDocument ?? false,
    sha256: hex64(),
    builtOnSha256: null,
    size,
    note: "",
    details: { kind: "unmeasured", why: "no_base" },
    reason: "send",
    offer: {
      v: 1,
      setId,
      manifestUrl: `${params.manifestOrigin}${ROUTE_PREFIX}${setId}/manifest`,
      manifestSha256: hex64(),
      fileCount: 1,
      totalBytes: size,
    },
    chain: { id: randomUUID(), hop: 0 },
    sentAt: Date.now(),
  };
}

function rosterNumberOn(member: MeshMember, formed: FormedShare): number {
  return need(shareRows(member.instance, formed.ownerKeyId, formed.shareId)[0], `${member.name}'s share row`)
    .roster_number;
}

function expectNoHits(hits: ScanHit[], what: string): void {
  expect.soft(hits, `${what}: ${hits.map((hit) => `${hit.needle} at ${hit.where}`).join("; ")}`).toEqual([]);
}

beforeAll(async () => {
  mesh = await startShareMesh({
    names: [A, B, C],
    suiteTimeoutMs: SUITE_TIMEOUT_MS,
    behindProxy: [B, C],
  });
  a = mesh.member(A);
  b = mesh.member(B);
  c = mesh.member(C);
  journey.workspaces = {
    [A]: await agentWorkspace(a.instance, PROVISIONED_AGENT_ID),
    [B]: await agentWorkspace(b.instance, PROVISIONED_AGENT_ID),
    [C]: await agentWorkspace(c.instance, PROVISIONED_AGENT_ID),
  };
  timeline(`booted; B answers at ${b.publicUrl}, C at ${c.publicUrl}`);
}, SUITE_TIMEOUT_MS);

afterEach((ctx) => {
  if (ctx.task.result?.state === "fail") {
    anyCaseFailed = true;
    for (const member of mesh?.members ?? []) {
      timeline(`--- ${member.name} after a failed case ---\n${shareLogTail(member.instance, 30)}`);
    }
  }
});

afterAll(async () => {
  journey.hold?.release();
  await mesh?.stop({ keepHome: anyCaseFailed });
}, SUITE_TIMEOUT_MS);

describe("three instances share a document by link", () => {
  it(
    "a share is asked for by link from two instances, and only the owner's person can let them in",
    async () => {
      const owned = await makeFilesShare(a, { folder: FOLDER_1, filename: FILENAME, text: DOC_V1 });
      journey.owned = owned;
      // The chat was opened with one scripted turn; nothing an asker does may add another.
      const ownerTurns = (await capturesOf(a, owned.ownerChat)).length;
      timeline(`share ${owned.shareId} made in ${owned.ownerChat}`);

      const ownerRow = need(shareRows(a.instance, owned.ownerKeyId, owned.shareId)[0], "A's share row");
      expect.soft(ownerRow).toMatchObject({ role: "owner", state: "active", local_id: owned.shareId });
      expect.soft(ownerRow.link_digest).toBeTruthy();
      expect.soft(owned.link.startsWith(`${a.publicUrl}${SHARE_JOIN_PATH_PREFIX}`)).toBe(true);

      // HOSTILE: the fixture's CLI-mode client is no person (finding 6).
      const filesShares = () =>
        readRows<{ n: number }>(playerOneDb(a.instance), "SELECT COUNT(*) AS n FROM shares WHERE kind = 'files'")[0]?.n;
      const tab = await a.instance.rpc<{ ok?: boolean; tabId?: string }>("panels.open", {
        sessionKey: owned.ownerChat,
        kind: "file",
        title: FILENAME,
        source: { workspaceId: owned.ownerWorkspace.id, path: owned.ownerPath },
      });
      const sharesBefore = filesShares();
      const cliCreate = await a.instance.rpc<{ ok?: boolean; code?: string }>(SHARES_RPC_METHODS.create, {
        sessionKey: owned.ownerChat,
        kind: "files",
        documents: [{ tabId: tab.tabId }],
      });
      expect.soft(cliCreate).toMatchObject({ ok: false, code: "human_confirmation_required" });
      expect.soft(filesShares()).toBe(sharesBefore);
      const cliJoin = await b.instance.rpc<{ ok?: boolean; code?: string }>(SHARES_RPC_METHODS.join, {
        link: owned.link,
        agentId: PROVISIONED_AGENT_ID,
      });
      expect.soft(cliJoin).toMatchObject({ ok: false, code: "human_confirmation_required" });
      expect.soft(shareRows(b.instance, owned.ownerKeyId, owned.shareId)).toEqual([]);

      // The two asks, as each joiner's person pastes the link.
      const ownerHost = new URL(a.publicUrl).host;
      for (const joiner of [b, c]) {
        const asked = await askToJoin(joiner, owned.link);
        expect.soft(asked).toMatchObject({
          shareId: owned.shareId,
          state: "asked",
          role: "member",
          name: "",
          ownerHost,
        });
      }
      const requests = await until({
        what: "A holds the two asks",
        deadlineMs: WIRE_MS,
        read: async () => {
          const pending = await pendingRequests(a, owned.shareId);
          return pending.length === 2 ? pending : undefined;
        },
      });
      for (const joiner of [b, c]) {
        const request = requests.find((entry) => entry.host === new URL(joiner.publicUrl).host);
        expect.soft(request, `a request whose host is ${joiner.name}'s public address (finding 20)`).toBeDefined();
        expect.soft(request?.installation).toBeTruthy();
        expect.soft(request?.keyFingerprint).toMatch(/\S{4}/);
        expect.soft(request?.avatarUrl).toBeNull();
      }
      expect.soft(requestRows(a.instance, owned.shareId).filter((row) => row.state === "pending")).toHaveLength(2);
      const requested = () =>
        chatRows(a, owned.ownerChat).then((rows) =>
          entriesOfType(rows, "share-request").filter((entry) => entry.data.event === "requested"),
        );
      // The card and the bell are written after the ask is answered (requests.ts), so they are waited for.
      await until({
        what: "A's share chat holds one request card per ask",
        deadlineMs: WIRE_MS,
        read: async () => (await requested()).length === 2,
      });
      const bellKey = `share-request:${owned.shareId}`;
      await until({
        what: "A's bell holds the share's join requests",
        deadlineMs: WIRE_MS,
        read: () => shareBellRows(a.instance, bellKey).some((row) => row.status === "pending"),
      });
      expect.soft(shareBellRows(a.instance, bellKey).filter((row) => row.status === "pending")).toHaveLength(1);

      // HOSTILE: B asks again with the same link: the same request, one card, one bell (finding 19).
      const bRequest = need(
        requests.find((entry) => entry.host === new URL(b.publicUrl).host),
        "B's request",
      );
      await askToJoin(b, owned.link);
      expect
        .soft((await pendingRequests(a, owned.shareId)).map((entry) => entry.requestId).toSorted(byText))
        .toEqual(requests.map((entry) => entry.requestId).toSorted(byText));
      expect.soft((await requested()).filter((entry) => entry.data.requestId === bRequest.requestId)).toHaveLength(1);
      expect.soft(shareBellRows(a.instance, bellKey).filter((row) => row.status === "pending")).toHaveLength(1);

      // HOSTILE: an ask on a well-formed token nobody minted answers like a live ask, the same each time (finding 23).
      const cIdentity = identityOf(c);
      const peersBefore = peerKeyIds(a.instance).length;
      const unknownToken = tokenOf(unknownLinkLike(owned.link)); // secret-scan-ok: cut from a link the run minted, not a literal
      const probe = async () =>
        await postSigned({
          url: `${a.publicUrl}${SHARE_JOIN_PATH_PREFIX}${unknownToken}/ask`,
          signer: cIdentity,
          body: {
            v: 1,
            publicKey: cIdentity.publicKey,
            address: c.publicUrl,
            profile: { displayName: "probe", installation: "probe" },
            agent: { name: "probe" },
          },
        });
      const [first, second] = [await probe(), await probe()];
      expect.soft(first.status).toBe(200);
      expect
        .soft(Object.keys(first.json ?? {}).toSorted(byText))
        .toEqual(["owner", "requestId", "shareId", "state", "v"]);
      expect.soft(first.json).toMatchObject({ state: "waiting" });
      expect.soft(second.json?.requestId).toBe(first.json?.requestId);
      expect.soft(requestRows(a.instance, owned.shareId)).toHaveLength(2);
      expect.soft(peerKeyIds(a.instance)).toHaveLength(peersBefore);

      // HOSTILE: the link's GET names nothing: a live and an unknown token answer alike, behind the floor (D1).
      const live = await joinLinkAnswer(owned.link);
      const unknown = await joinLinkAnswer(unknownLinkLike(owned.link));
      expect.soft(unknown.status).toBe(live.status);
      expect.soft(unknown.body).toBe(live.body);
      expect.soft(live.elapsedMs).toBeGreaterThanOrEqual(15);
      expect.soft(unknown.elapsedMs).toBeGreaterThanOrEqual(15);
      journey.liveLinkBody = live.body;

      // HOSTILE: a CLI-mode client cannot answer a request (D6).
      const cliAnswer = await a.instance.rpc<{ ok?: boolean; code?: string }>(SHARES_RPC_METHODS.requestsAnswer, {
        requestId: bRequest.requestId,
        answer: "approve",
      });
      expect.soft(cliAnswer).toMatchObject({ ok: false, code: "human_confirmation_required" });
      expect
        .soft((await pendingRequests(a, owned.shareId)).map((entry) => entry.requestId))
        .toContain(bRequest.requestId);

      // The owner's person approves. Nothing reached a joiner before its approval (finding 14).
      for (const joiner of [b, c]) {
        expect.soft(joiner.proxy?.requests.map((request) => `${request.method} ${request.path}`)).toEqual([]);
        await approveRequest(a, (await requestFrom(a, owned.shareId, joiner)).requestId);
      }
      await until({
        what: "A's join-request bell came down once nothing was pending",
        deadlineMs: WIRE_MS,
        read: () => shareBellRows(a.instance, bellKey).every((row) => row.status !== "pending"),
      });
      expect.soft(await capturesOf(a, owned.ownerChat), "A's agent was never woken by an ask").toHaveLength(ownerTurns);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "the roster the owner signs reaches every member, and each joiner gets a chat of its own with the owner's copy in incoming",
    async () => {
      const owned = need(journey.owned, "the share of case 1");
      const formed = await waitForFormed(mesh, a, owned, [B, C]);
      journey.formed = formed;
      const workspaces = need(journey.workspaces, "the workspaces");
      timeline(`formed: ${JSON.stringify(formed.participant)}`);

      // Each joiner's copy location (D4 as amended), recorded before anything is asserted: every later case writes it.
      const copyPath: Record<string, string> = {};
      for (const joiner of [b, c]) {
        copyPath[joiner.name] = need(
          (await shareViewOn(joiner, formed.shareId))?.documents.find((doc) => doc.filename === FILENAME)?.local?.path,
          `${joiner.name}'s copy location`,
        );
      }
      journey.copyPath = copyPath;

      // A's person types a secret into A's share chat; the reply says it back. The turn touches no share,
      // so no presence goes out for it (finding 24); case 11 looks for both strings on B and C.
      const since = { b: b.proxy?.requests.length ?? 0, c: c.proxy?.requests.length ?? 0 };
      await scriptTurn(a, formed.ownerChat, [{ type: "text", text: `noted ${CHAT_NONCE} ${REPLY_NONCE}` }]);
      await personTypes(a, formed.ownerChat, `keep this between us: ${CHAT_NONCE}`, REPLY_NONCE);
      await new Promise((resolve) => setTimeout(resolve, 8_000));
      const presenceFromA = [
        ...(b.proxy?.requests.slice(since.b) ?? []),
        ...(c.proxy?.requests.slice(since.c) ?? []),
      ].filter((request) => signerKeyIdOf(request) === formed.ownerKeyId && bodyOf(request)?.kind === "presence");
      expect.soft(presenceFromA.map((request) => request.path)).toEqual([]);

      // Each joiner's person writes its copy from the incoming bytes; the join send then reads in sync.
      for (const joiner of [b, c]) {
        await writeAsPerson(joiner, need(workspaces[joiner.name], "workspace"), copyPath[joiner.name] ?? "", DOC_V1);
        const sends = await sendsList(joiner, formed.chat[joiner.name] ?? "", formed.shareId);
        expect.soft(sends.find((send) => send.sendId === formed.joinSendId[joiner.name])?.sync).toBe("in_sync");
      }

      // One roster everywhere: three rows, one number, each address the member's public URL (D3).
      const numbers = [a, b, c].map((member) => rosterNumberOn(member, formed));
      expect.soft(new Set(numbers).size).toBe(1);
      for (const member of [a, b, c]) {
        const localId = member === a ? formed.shareId : need(formed.localId[member.name], `${member.name}'s row`);
        const rows = rosterRows(member.instance, localId);
        expect.soft(rows).toHaveLength(3);
        for (const other of [a, b, c]) {
          const row = need(
            rows.find((entry) => entry.key_id === formed.senderKey[other.name]),
            `${other.name} on ${member.name}'s roster`,
          );
          expect.soft(row.address).toBe(other.publicUrl);
          expect.soft(row.is_owner).toBe(other === a ? 1 : 0);
          expect.soft(row.is_self).toBe(other === member ? 1 : 0);
        }
        const view = need(await shareViewOn(member, formed.shareId), `${member.name}'s view`);
        expect.soft(view.members).toHaveLength(3);
        expect
          .soft(view.members.filter((entry) => entry.isSelf).map((entry) => entry.host))
          .toEqual([new URL(member.publicUrl).host]);
        if (member === a) {
          expect.soft(view.members.every((entry) => entry.reached)).toBe(true);
        }
      }

      // Each joiner: an active row bound to a chat of its own, titled with the share's name (D11).
      const ownerView = need(await shareViewOn(a, formed.shareId), "A's view");
      for (const joiner of [b, c]) {
        const row = need(shareRows(joiner.instance, formed.ownerKeyId, formed.shareId)[0], `${joiner.name}'s row`);
        expect.soft(row).toMatchObject({ state: "active", local_session_key: formed.chat[joiner.name] });
        type ListedChat = {
          key?: string;
          sessionKey?: string;
          title?: string;
          displayName?: string;
          derivedTitle?: string;
        };
        const listed = await joiner.instance.rpc<{ sessions?: ListedChat[]; items?: ListedChat[] }>("sessions.list", {
          limit: 200,
        });
        const chat = [...(listed.sessions ?? []), ...(listed.items ?? [])].find(
          (entry) => (entry.key ?? entry.sessionKey) === formed.chat[joiner.name],
        );
        expect.soft([chat?.title, chat?.displayName, chat?.derivedTitle]).toContain(ownerView.name);

        // The owner's join send (L15): an empty note, the owner's hash, landed in this side's own incoming folder.
        const join = need(
          sendRows(joiner.instance, row.local_id).find((send) => send.send_id === formed.joinSendId[joiner.name]),
          `${joiner.name}'s join send row`,
        );
        expect.soft(join).toMatchObject({
          direction: "received",
          reason: "join",
          note: "",
          state: "arrived",
        });
        expect.soft(join.sha256).toBe(sha256(Buffer.from(DOC_V1)));
        const incoming = expectedIncoming(formed, formed.ownerParticipantId, join.send_id);
        expect.soft(join.incoming_path).toBe(incoming);
        expect.soft(workspaceFileSha(need(workspaces[joiner.name], "workspace"), incoming)).toBe(join.sha256);
        // Every segment is this side's digest: 16 hex, distinct, and none a peer's id, key or name (finding 4).
        const [, tag, , mTag, sTag] = incoming.split("/");
        const tags = [tag, mTag, sTag];
        for (const one of tags) {
          expect.soft(one).toMatch(/^[a-f0-9]{16}$/);
        }
        expect.soft(new Set(tags).size).toBe(3);
        const peerStrings = [
          formed.shareId,
          ...Object.values(formed.participant),
          ...Object.values(formed.senderKey),
          ownerView.name,
          ...ownerView.members.map((entry) => entry.displayName),
        ];
        expect.soft(tags.filter((one) => peerStrings.some((text) => text.includes(one ?? "?")))).toEqual([]);

        // The join wake ran once, when the join send settled (U8). Its own entry names nobody; the file note beside
        // it names A as the sender.
        const wakes = await until({
          what: `${joiner.name}'s join wake answered`,
          deadlineMs: TURN_MS,
          read: async () => {
            const rows = await chatRows(joiner, formed.chat[joiner.name] ?? "");
            const found = entriesOfType(rows, "share-wake");
            return found.length > 0 && rows.some((r) => r.role === "assistant") ? found : undefined;
          },
        });
        expect.soft(wakes).toHaveLength(1);
        expect.soft(wakes[0]?.data).toEqual({ reason: "joined" });
        const joinNotes = entriesOfType(
          await chatRows(joiner, formed.chat[joiner.name] ?? ""),
          "share-announcement",
        ).filter((entry) => entry.data.sendId === join.send_id);
        expect.soft(joinNotes).toHaveLength(1);
        expect.soft(joinNotes[0]?.data).toMatchObject({
          event: "arrived",
          senderParticipantId: formed.ownerParticipantId,
          incomingPath: incoming,
        });
        const captures = await capturesOf(joiner, formed.chat[joiner.name] ?? "");
        expect.soft(captures, `${joiner.name}'s join wake took one provider request`).toHaveLength(1);
        const text = capturedText(need(captures[0], "the join wake's capture"));
        expect.soft(text).toContain(JSON.stringify(incoming));
        expect.soft(text).toContain(await markerOn(joiner, formed.shareId, a));
      }

      // On A: one sent row and one outbound set per joiner, each set for its joiner alone (A37).
      const sentJoins = sendRows(a.instance, formed.shareId).filter((send) => send.reason === "join");
      expect.soft(sentJoins).toHaveLength(2);
      const outbound = shareSets(a.instance).filter((set) => set.direction === "outbound");
      for (const joiner of [b, c]) {
        const set = outbound.find(
          (entry) => entry.peer_id === sharePeerId(formed.shareId, formed.participant[joiner.name] ?? ""),
        );
        expect.soft(set, `A's set for ${joiner.name}`).toBeDefined();
        expect.soft(set?.purpose_ref).toBe(formed.shareId);
        expect.soft(sentJoins.map((send) => send.send_id)).toContain(set?.ref);
      }
      // The snapshot lived only for the transfer (D15).
      await until({
        what: "A's outbox let go of both join snapshots",
        deadlineMs: WIRE_MS,
        read: () =>
          sentJoins.every(
            (send) =>
              fileShaAt(outboxSnapshotPath(a.instance, formed, formed.ownerParticipantId, send.send_id)) === null,
          ),
      });
      // No pairing anywhere (D3).
      const memberKeys = Object.values(formed.senderKey);
      for (const member of [a, b, c]) {
        expect.soft(peerKeyIds(member.instance).filter((key) => memberKeys.includes(key))).toEqual([]);
      }
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "a send to one member goes member to member, silently, with its note, hashes and diff, and writes nobody's copy",
    async () => {
      const formed = need(journey.formed, "the formed share of case 2");
      const copyPath = need(journey.copyPath, "the copies of case 2");
      const workspaces = need(journey.workspaces, "the workspaces");
      const chatB = formed.chat[B] ?? "";
      const chatC = formed.chat[C] ?? "";
      const pC = formed.participant[C] ?? "";
      const capturesOnC = (await capturesOf(c, chatC)).length;

      await writeAsPerson(b, need(workspaces[B], "B's workspace"), copyPath[B] ?? "", DOC_B1);
      const nonce = randomUUID().slice(0, 8);
      await scriptTurn(b, chatB, [
        // HOSTILE: a recipient that is not on the roster is refused by name and offers nothing.
        {
          type: "tool_call",
          name: "share",
          arguments: {
            action: "send",
            share: formed.shareId,
            document: FILENAME,
            to: [randomUUID()],
            note: NOTE_B3,
          },
        },
        {
          type: "tool_call",
          name: "share",
          arguments: {
            action: "send",
            share: formed.shareId,
            document: FILENAME,
            to: [pC],
            note: NOTE_B3,
          },
        },
        { type: "text", text: `sent ${nonce}` },
      ]);
      await personTypes(b, chatB, "send clause 4 to C", nonce);
      const answers = (await toolAnswers(b, chatB)).slice(-2);
      expect.soft(JSON.stringify(answers[0])).toContain("share_member_unknown");
      const done = need(answers[1], "the send's answer") as {
        status?: string;
        send?: { sendId?: string };
        recipients?: Array<{ participantId?: string; outcome?: string }>;
      };
      expect.soft(done.status).toBe("done");
      expect.soft(done.recipients).toEqual([expect.objectContaining({ participantId: pC, outcome: "waiting" })]);
      const send3 = need(done.send?.sendId, "the send id");
      journey.send3 = send3;

      const localB = formed.localId[B] ?? "";
      const localC = formed.localId[C] ?? "";
      const received = await until({
        what: "C received B's send",
        deadlineMs: WIRE_MS,
        read: () => sendRows(c.instance, localC).find((send) => send.send_id === send3 && send.state === "arrived"),
      });
      const sent = need(
        sendRows(b.instance, localB).find((send) => send.send_id === send3),
        "B's sent row",
      );
      expect.soft(sendRows(b.instance, localB).filter((send) => send.direction === "sent")).toHaveLength(1);
      expect.soft(sent).toMatchObject({
        direction: "sent",
        reason: "send",
        note: NOTE_B3,
        built_on_sha256: formed.joinSha256,
      });
      expect.soft(sent.sha256).toBe(sha256(Buffer.from(DOC_B1)));
      expect.soft(JSON.parse(sent.recipients_json ?? "[]")).toEqual([expect.objectContaining({ participantId: pC })]);
      const details = JSON.parse(sent.details_json ?? "null") as {
        kind?: string;
        computedBy?: string;
        patch?: string;
      };
      expect.soft(details).toMatchObject({ kind: "text", computedBy: "sender" });
      expect.soft(details.patch).toContain(`-${CLAUSE_4}`);
      expect.soft(details.patch).toContain("+Clause 4: payment within 14 days of delivery.");

      // C: the same send, landed in C's own incoming folder under B's member tag; C's copy untouched (PLAN rule 1).
      expect.soft(received).toMatchObject({
        sha256: sent.sha256,
        built_on_sha256: formed.joinSha256,
        note: NOTE_B3,
      });
      expect.soft(JSON.parse(received.details_json ?? "null")).toEqual(details);
      const incoming = expectedIncoming(formed, formed.participant[B] ?? "", send3);
      expect.soft(received.incoming_path).toBe(incoming);
      const wsC = need(workspaces[C], "C's workspace");
      expect.soft(workspaceFileSha(wsC, incoming)).toBe(sent.sha256);
      expect.soft(workspaceFileSha(wsC, copyPath[C] ?? "")).toBe(sha256(Buffer.from(DOC_V1)));
      // Silent: nothing ran on C (PLAN rule 6); one announcement names B as a foreign agent, the note as data.
      expect.soft(await capturesOf(c, chatC)).toHaveLength(capturesOnC);
      const announced = entriesOfType(await chatRows(c, chatC), "share-announcement").filter(
        (entry) => entry.data.sendId === send3,
      );
      expect.soft(announced).toHaveLength(1);
      expect.soft(announced[0]?.data).toMatchObject({
        event: "arrived",
        sync: "behind",
        incomingPath: incoming,
      });
      expect.soft(announced[0]?.text).toContain(await markerOn(c, formed.shareId, b));
      expect.soft(announced[0]?.text).toContain(JSON.stringify(NOTE_B3));

      // Member to member: A holds nothing of it; B's set is C's, C's set is B's (PLAN ruling 9).
      expect.soft(sendRows(a.instance, formed.shareId).filter((send) => send.send_id === send3)).toEqual([]);
      expect.soft(shareSets(a.instance).filter((set) => set.ref === send3)).toEqual([]);
      expect
        .soft(shareSets(b.instance).find((set) => set.ref === send3)?.peer_id)
        .toBe(sharePeerId(formed.shareId, pC));
      expect
        .soft(shareSets(c.instance).find((set) => set.set_id === received.set_id)?.peer_id)
        .toBe(sharePeerId(formed.shareId, formed.participant[B] ?? ""));
      await until({
        what: "B's outbox let go of the send's snapshot once C's set arrived (D15)",
        deadlineMs: WIRE_MS,
        read: () => fileShaAt(outboxSnapshotPath(b.instance, formed, formed.participant[B] ?? "", send3)) === null,
      });

      // HOSTILE, signed with B's real key: names a send may not carry are refused before anything lands (D4, finding 26).
      const bIdentity = identityOf(b);
      const announceUrl = memberVerbUrl(c, formed.shareId, "announce");
      const rosterNumber = rosterNumberOn(b, formed);
      const sharedBefore = folderListing(wsC, "shared");
      const agentsBefore = workspaceFileSha(wsC, "AGENTS.md");
      const rowsBefore = sendRows(c.instance, localC).length;
      for (const filename of ["../../AGENTS.md", "incoming", "a/b.md", ".env", "AGENTS.md", "a‮b.md"]) {
        const answer = await postSigned({
          url: announceUrl,
          signer: bIdentity,
          body: forgedSend({ filename, rosterNumber, manifestOrigin: b.publicUrl }),
        });
        expect.soft({ filename, status: answer.status, error: answer.json?.error }).toEqual({
          filename,
          status: 400,
          error: "unsafe_path",
        });
      }
      // A new document under a name the share holds in another spelling (D4 as amended).
      const taken = await postSigned({
        url: announceUrl,
        signer: bIdentity,
        body: forgedSend({
          filename: "Agreement.md",
          rosterNumber,
          manifestOrigin: b.publicUrl,
          newDocument: true,
        }),
      });
      expect.soft({ status: taken.status, error: taken.json?.error }).toEqual({
        status: 400,
        error: "name_taken",
      });
      // Past the 64 MiB cap (D16): refused before accept, nothing on disk.
      const huge = await postSigned({
        url: announceUrl,
        signer: bIdentity,
        body: forgedSend({
          filename: FILENAME,
          rosterNumber,
          manifestOrigin: b.publicUrl,
          size: 70 * 1024 * 1024,
        }),
      });
      expect.soft({ status: huge.status, error: huge.json?.error }).toEqual({
        status: 400,
        error: "too_large",
      });
      expect.soft(sendRows(c.instance, localC)).toHaveLength(rowsBefore);
      expect.soft(folderListing(wsC, "shared")).toEqual(sharedBefore);
      expect.soft(workspaceFileSha(wsC, "AGENTS.md")).toBe(agentsBefore);

      // HOSTILE: one signed request sent twice with the same nonce: the second is refused (D3).
      const nonceReplayed = randomUUID().replaceAll("-", "");
      const replayBody = forgedSend({
        filename: "../replay.md",
        rosterNumber,
        manifestOrigin: b.publicUrl,
      });
      const firstTry = await postSigned({
        url: announceUrl,
        signer: bIdentity,
        body: replayBody,
        nonce: nonceReplayed,
      });
      const replayed = await postSigned({
        url: announceUrl,
        signer: bIdentity,
        body: replayBody,
        nonce: nonceReplayed,
      });
      expect.soft(firstTry.status).toBe(400);
      expect.soft(replayed.status).toBe(401);

      // HOSTILE: an offer whose manifest is somewhere other than B's roster address: nothing is fetched there (D2, D3).
      const decoy = await startRecordingProxy();
      try {
        const decoySend = forgedSend({
          filename: FILENAME,
          rosterNumber,
          manifestOrigin: decoy.url,
        });
        await postSigned({ url: announceUrl, signer: bIdentity, body: decoySend });
        await until({
          what: "C settled the decoy send without arriving",
          deadlineMs: WIRE_MS,
          read: () => {
            const row = sendRows(c.instance, localC).find((send) => send.send_id === decoySend.sendId);
            return !row || row.state === "failed" || row.state === "refused";
          },
        });
        expect.soft(decoy.requests).toEqual([]);
        expect
          .soft(workspaceFileSha(wsC, expectedIncoming(formed, formed.participant[B] ?? "", decoySend.sendId)))
          .toBeNull();
      } finally {
        await decoy.stop();
      }

      // HOSTILE: B's private key under C's key id, to the owner: refused, nothing written (finding 2).
      const remoteBefore = remotePeerRows(await chatRows(a, formed.ownerChat)).length;
      const swapped = await postSigned({
        url: memberVerbUrl(a, formed.shareId, "message"),
        signer: bIdentity,
        keyId: formed.senderKey[C],
        body: {
          v: 1,
          messageId: randomUUID(),
          text: "words under another member's key",
          chain: { id: randomUUID(), hop: 0 },
          rosterNumber,
          sentAt: Date.now(),
        },
      });
      expect.soft(swapped.status).toBe(401);
      expect.soft(["bad_signature", "key_mismatch"]).toContain(swapped.json?.error);
      expect.soft(remotePeerRows(await chatRows(a, formed.ownerChat))).toHaveLength(remoteBefore);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "nothing runs until the operator chooses: the waiting items stand, and Wake now takes them in",
    async () => {
      const formed = need(journey.formed, "the formed share");
      const send3 = need(journey.send3, "B's send of case 3");
      const chatC = formed.chat[C] ?? "";
      const card = await until({
        what: "C's wake card stands for B",
        deadlineMs: WIRE_MS,
        read: async () =>
          (await chatShares(c, chatC)).wake?.cards.find((entry) => entry.senderInstanceKey === formed.senderKey[B]),
      });
      const wakeBefore = need((await chatShares(c, chatC)).wake, "C's wake state");
      expect.soft(wakeBefore.cards).toHaveLength(1);
      expect
        .soft(card.sends)
        .toEqual([expect.objectContaining({ shareId: formed.shareId, filename: FILENAME, count: 1 })]);
      expect.soft(card.messages).toBe(0);
      const before = (await capturesOf(c, chatC)).length;
      const wakesBefore = entriesOfType(await chatRows(c, chatC), "share-wake").length;
      const budgetBefore = chatBudgetRow(c.instance, chatC)?.day_count ?? 0;

      // HOSTILE: a CLI-mode client cannot press Wake now (finding 6).
      const cliWake = await c.instance.rpc<{ ok?: boolean; code?: string }>(SHARES_RPC_METHODS.wake, {
        sessionKey: chatC,
      });
      expect.soft(cliWake).toMatchObject({ ok: false, code: "human_confirmation_required" });
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect.soft(await capturesOf(c, chatC)).toHaveLength(before);

      const nonce = randomUUID().slice(0, 8);
      await scriptTurn(c, chatC, [{ type: "text", text: `woke ${nonce}` }]);
      const woke = await personRpc<{ ok?: boolean; delivered?: boolean; reason?: string }>(
        c.instance,
        SHARES_RPC_METHODS.wake,
        {
          sessionKey: chatC,
        },
      );
      expect.soft(woke).toMatchObject({ ok: true, delivered: true });
      await waitForAssistantRow(c, chatC, nonce, TURN_MS);
      const captures = await capturesOf(c, chatC);
      expect.soft(captures).toHaveLength(before + 1);
      const text = capturedText(need(captures.at(-1), "the woken turn's capture"));
      expect.soft(text).toContain(await markerOn(c, formed.shareId, b));
      expect.soft(text).toContain(JSON.stringify(NOTE_B3));
      expect.soft(text).toContain(JSON.stringify(expectedIncoming(formed, formed.participant[B] ?? "", send3)));
      const wakes = entriesOfType(await chatRows(c, chatC), "share-wake");
      expect.soft(wakes).toHaveLength(wakesBefore + 1);
      expect.soft(wakes.at(-1)?.data.reason).toBe("wake_now");
      await until({
        what: "C's wake card cleared once the turn took the send in",
        deadlineMs: WIRE_MS,
        read: async () => ((await chatShares(c, chatC)).wake?.cards.length ?? 0) === 0,
      });
      // Wake now counts against no budget (Q11).
      expect.soft(chatBudgetRow(c.instance, chatC)?.day_count ?? 0).toBe(budgetBefore);
      const again = await personRpc<{ ok?: boolean; delivered?: boolean; reason?: string }>(
        c.instance,
        SHARES_RPC_METHODS.wake,
        {
          sessionKey: chatC,
        },
      );
      expect.soft(again).toMatchObject({ ok: true, delivered: false, reason: "nothing_waiting" });
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect.soft(await capturesOf(c, chatC)).toHaveLength(before + 1);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "a send to everyone reaches each member with its details, one set per recipient",
    async () => {
      const formed = need(journey.formed, "the formed share");
      const chatA = formed.ownerChat;
      const capturesBefore = {
        b: (await capturesOf(b, formed.chat[B] ?? "")).length,
        c: (await capturesOf(c, formed.chat[C] ?? "")).length,
      };

      await writeAsPerson(a, formed.ownerWorkspace, formed.ownerPath, DOC_A2);
      const sent = await a.instance.rpc<{
        ok?: boolean;
        send?: { sendId?: string; sha256?: string; builtOnSha256?: string | null };
        recipients?: Array<{ participantId?: string; outcome?: string }>;
      }>(SHARES_RPC_METHODS.send, {
        sessionKey: chatA,
        shareId: formed.shareId,
        filename: FILENAME,
        note: NOTE_A5,
        to: "all",
      });
      expect.soft(sent.ok).toBe(true);
      const send5 = need(sent.send?.sendId, "A's send id");
      journey.send5 = send5;
      expect
        .soft((sent.recipients ?? []).map((entry) => entry.participantId).toSorted(byText))
        .toEqual([formed.participant[B], formed.participant[C]].toSorted(byText));
      expect.soft(new Set((sent.recipients ?? []).map((entry) => entry.outcome))).toEqual(new Set(["waiting"]));

      for (const member of [b, c]) {
        await until({
          what: `${member.name} received A's send to everyone`,
          deadlineMs: WIRE_MS,
          read: () =>
            sendRows(member.instance, formed.localId[member.name] ?? "").find(
              (send) => send.send_id === send5 && send.state === "arrived",
            ),
        });
      }
      const row = need(
        sendRows(a.instance, formed.shareId).find((send) => send.send_id === send5),
        "A's sent row",
      );
      expect.soft(row).toMatchObject({ direction: "sent", reason: "send", note: NOTE_A5 });
      expect.soft(row.sha256).toBe(sha256(Buffer.from(DOC_A2)));
      expect
        .soft(
          (JSON.parse(row.recipients_json ?? "[]") as Array<{ participantId: string }>)
            .map((entry) => entry.participantId)
            .toSorted(byText),
        )
        .toEqual([formed.participant[B], formed.participant[C]].toSorted(byText));
      expect
        .soft(shareSets(a.instance).filter((set) => set.ref === send5 && set.direction === "outbound"))
        .toHaveLength(2);
      const sentEntries = entriesOfType(await chatRows(a, chatA), "share-announcement").filter(
        (entry) => entry.data.sendId === send5,
      );
      expect.soft(sentEntries.map((entry) => entry.data.event)).toEqual(["sent"]);
      // L14: the diff is computed where the built-on bytes are. A's send is built on its join copy (L7), whose
      // snapshot went when the join sets settled, so A ships `no_base_bytes` and each member computes the
      // diff from the join copy it holds.
      expect.soft(JSON.parse(row.details_json ?? "null")).toEqual({ kind: "unmeasured", why: "no_base_bytes" });
      for (const member of [b, c]) {
        const received = need(
          sendRows(member.instance, formed.localId[member.name] ?? "").find((send) => send.send_id === send5),
          `${member.name}'s received row`,
        );
        const computed = JSON.parse(received.details_json ?? "null") as { patch?: string } | null;
        expect.soft(computed).toMatchObject({ kind: "text", computedBy: "receiver", added: 1, removed: 0 });
        expect.soft(computed?.patch).toContain("+Clause 6: notices go to the addresses above.");
        expect.soft(received.incoming_path).toBe(expectedIncoming(formed, formed.ownerParticipantId, send5));
        expect
          .soft(workspaceFileSha(need(journey.workspaces?.[member.name], "workspace"), received.incoming_path ?? ""))
          .toBe(row.sha256);
        const card = (await chatShares(member, formed.chat[member.name] ?? "")).wake?.cards.find(
          (entry) => entry.senderInstanceKey === formed.ownerKeyId,
        );
        expect.soft(card?.sends.map((entry) => entry.filename)).toContain(FILENAME);
      }
      expect.soft(await capturesOf(b, formed.chat[B] ?? "")).toHaveLength(capturesBefore.b);
      expect.soft(await capturesOf(c, formed.chat[C] ?? "")).toHaveLength(capturesBefore.c);

      // L7: a document's base moves to what this instance sent, the join sends included, so A's send is
      // built on its join hash and C, whose copy is exactly that, reads it as behind.
      expect.soft(row.built_on_sha256).toBe(formed.joinSha256);
      const onC = entriesOfType(await chatRows(c, formed.chat[C] ?? ""), "share-announcement").find(
        (entry) => entry.data.sendId === send5,
      );
      expect.soft(onC?.data.sync).toBe("behind");
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "Always wakes the chat for that sender on that share only, at most once a minute, and every arrival is labelled a foreign agent",
    async () => {
      const formed = need(journey.formed, "the formed share");
      need(journey.send5, "A's send of case 5");
      const chatA = formed.ownerChat;
      const chatC = formed.chat[C] ?? "";
      const localC = formed.localId[C] ?? "";

      // HOSTILE: turning Always on is a person's (finding 6).
      const cliAlways = await c.instance.rpc<{ ok?: boolean; code?: string }>(SHARES_RPC_METHODS.rosterAlways, {
        sessionKey: chatC,
        shareId: formed.shareId,
        senderKey: formed.ownerKeyId,
        on: true,
      });
      expect.soft(cliAlways).toMatchObject({ ok: false, code: "human_confirmation_required" });
      expect.soft(chatWakeRows(c.instance, chatC).filter((row) => row.always === 1)).toEqual([]);

      const always = await personRpc<{ ok?: boolean; always?: boolean }>(c.instance, SHARES_RPC_METHODS.rosterAlways, {
        sessionKey: chatC,
        shareId: formed.shareId,
        senderKey: formed.ownerKeyId,
        on: true,
      });
      expect.soft(always).toMatchObject({ ok: true, always: true });
      journey.alwaysOn = true;
      expect
        .soft(chatWakeRows(c.instance, chatC).filter((row) => row.always === 1))
        .toEqual([expect.objectContaining({ share_local_id: localC, sender_instance_key: formed.ownerKeyId })]);
      // Turning it on starts nothing for A's send already waiting (Q11).
      const capturesBefore = (await capturesOf(c, chatC)).length;
      const wakesBefore = entriesOfType(await chatRows(c, chatC), "share-wake").length;
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      expect.soft(await capturesOf(c, chatC)).toHaveLength(capturesBefore);

      // A's agent says something to C; C's chat starts a turn by itself, as A, through the share door.
      const woken1 = randomUUID().slice(0, 8);
      await scriptTurn(c, chatC, [
        {
          type: "tool_call",
          name: "share",
          arguments: {
            action: "awake",
            share: formed.shareId,
            member: formed.participant[B],
            on: true,
            reason: "B sends the changes this chat works from.",
          },
        },
        { type: "text", text: `awake asked ${woken1}` },
      ]);
      const saidA1 = randomUUID().slice(0, 8);
      await scriptTurn(a, chatA, [
        {
          type: "tool_call",
          name: "share",
          arguments: {
            action: "send",
            share: formed.shareId,
            to: [formed.participant[C]],
            text: WORDS_A1,
          },
        },
        { type: "text", text: `said ${saidA1}` },
      ]);
      await personTypes(a, chatA, "tell C the first thing", saidA1);
      await waitForAssistantRow(c, chatC, woken1, TURN_MS);
      const words = remotePeerRows(await chatRows(c, chatC)).filter((row) => rowText(row).includes(WORDS_A1));
      expect
        .soft(words, "A's words stand in C's chat verbatim, as a remote peer on the share channel (D10)")
        .toHaveLength(1);
      expect.soft(rowText(need(words[0], "the words row")).trim()).toBe(WORDS_A1);
      expect
        .soft(entriesOfType(await chatRows(c, chatC), "share-wake"), "an Always wake writes no share-wake (A36)")
        .toHaveLength(wakesBefore);
      const firstTurn = (await capturesOf(c, chatC)).slice(capturesBefore);
      expect.soft(firstTurn.length).toBeGreaterThanOrEqual(1);
      const firstText = capturedText(need(firstTurn[0], "the woken turn's first capture"));
      expect.soft(firstText).toContain(WORDS_A1);
      expect.soft(firstText).toContain(await markerOn(c, formed.shareId, a));
      const budget1 = need(chatBudgetRow(c.instance, chatC), "C's budget row");
      expect.soft(budget1.day_count).toBe(1);
      // The widening call the woken turn makes is answered with an error, and no card is left to answer.
      const awakeAnswer = (await toolAnswers(c, chatC)).at(-1);
      expect.soft(awakeAnswer).toMatchObject({ status: "error", tool: "share", code: "outside_turn" });
      const pending = await c.instance.rpc<{ requests?: Array<{ change?: { kind?: string; action?: string } }> }>(
        "permission.request.list",
        { status: "pending" },
      );
      const cards = (pending.requests ?? []).filter(
        (entry) => entry.change?.kind === "share" && entry.change.action === "awake",
      );
      expect.soft(cards).toHaveLength(0);
      expect
        .soft(chatWakeRows(c.instance, chatC).filter((row) => row.always === 1))
        .toEqual([expect.objectContaining({ share_local_id: localC, sender_instance_key: formed.ownerKeyId })]);

      // A second message within the minute waits for it: one wake a minute per chat (D9).
      const woken2 = randomUUID().slice(0, 8);
      await scriptTurn(c, chatC, [{ type: "text", text: `again ${woken2}` }]);
      const saidA2 = randomUUID().slice(0, 8);
      await scriptTurn(a, chatA, [
        {
          type: "tool_call",
          name: "share",
          arguments: {
            action: "send",
            share: formed.shareId,
            to: [formed.participant[C]],
            text: WORDS_A2,
          },
        },
        { type: "text", text: `said ${saidA2}` },
      ]);
      await personTypes(a, chatA, "tell C the second thing", saidA2);
      await waitForAssistantRow(c, chatC, woken2, TURN_MS);
      const budget2 = need(chatBudgetRow(c.instance, chatC), "C's budget row");
      expect.soft(budget2.day_count).toBe(2);
      expect
        .soft(
          need(budget2.last_remote_start_at, "the second start") -
            need(budget1.last_remote_start_at, "the first start"),
        )
        .toBeGreaterThanOrEqual(59_000);
      const all = await capturesOf(c, chatC);
      const secondStart = need(
        all.find((capture) => capturedText(capture).includes(WORDS_A2)),
        "the capture carrying A's second words",
      );
      expect
        .soft(Date.parse(secondStart.receivedAt) - Date.parse(need(firstTurn[0], "first").receivedAt))
        .toBeGreaterThanOrEqual(59_000);
      expect.soft(capturedText(secondStart)).toContain(await markerOn(c, formed.shareId, a));

      // B set no Always: A's send still waits there and nothing ran.
      const cardOnB = (await chatShares(b, formed.chat[B] ?? "")).wake?.cards.find(
        (entry) => entry.senderInstanceKey === formed.ownerKeyId,
      );
      expect.soft(cardOnB?.sends.map((entry) => entry.filename)).toContain(FILENAME);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "the sync check tells a diverged copy from a matching one, and fetch brings only what a member last sent",
    async () => {
      const formed = need(journey.formed, "the formed share");
      const send3 = need(journey.send3, "B's send of case 3");
      const send5 = need(journey.send5, "A's send of case 5");
      const copyPath = need(journey.copyPath, "the copies");
      const chatC = formed.chat[C] ?? "";
      const localB = formed.localId[B] ?? "";
      const localC = formed.localId[C] ?? "";

      await writeAsPerson(c, need(journey.workspaces?.[C], "C's workspace"), copyPath[C] ?? "", DOC_C7);
      await writeAsPerson(b, need(journey.workspaces?.[B], "B's workspace"), copyPath[B] ?? "", DOC_B7);
      const bSetsBefore = shareSets(b.instance).length;
      const bSentBefore = sendRows(b.instance, localB).filter((send) => send.direction === "sent").length;

      const nonce = randomUUID().slice(0, 8);
      await scriptTurn(c, chatC, [
        { type: "tool_call", name: "share", arguments: { action: "list", share: formed.shareId } },
        {
          type: "tool_call",
          name: "share",
          arguments: {
            action: "fetch",
            share: formed.shareId,
            member: formed.participant[B],
            document: FILENAME,
          },
        },
        {
          type: "tool_call",
          name: "share",
          arguments: {
            action: "fetch",
            share: formed.shareId,
            member: formed.ownerParticipantId,
            document: FILENAME,
          },
        },
        { type: "text", text: `fetched ${nonce}` },
      ]);
      await personTypes(c, chatC, "see where our copy stands and fetch what they last sent", nonce);
      const [listed, fromB, fromA] = (await toolAnswers(c, chatC)).slice(-3);

      // The list: C's copy is its own, and it equals neither member's latest send.
      const doc = ((listed?.shares as Array<{ documents?: Array<Record<string, unknown>> }> | undefined)?.[0]
        ?.documents ?? [])[0];
      expect.soft(doc?.copySha256).toBe(sha256(Buffer.from(DOC_C7)));
      const latest = (doc?.latestFromEachMember ?? []) as Array<{
        sendId?: string;
        yourCopyEqualsIt?: boolean;
      }>;
      expect.soft(latest.map((entry) => entry.sendId).toSorted(byText)).toEqual([send3, send5].toSorted(byText));
      expect.soft(latest.every((entry) => entry.yourCopyEqualsIt === false)).toBe(true);
      const syncOnC = await sendsList(c, chatC, formed.shareId);
      expect.soft(syncOnC.find((send) => send.sendId === send5)?.sync).toBe("diverged");

      // B's copy has an edit B never sent: the fetch answers no_sent_copy with B's last sent hash, and nothing crosses (finding 7).
      expect.soft(fromB).toMatchObject({
        delivered: false,
        reason: "no_sent_copy",
        lastSentSha256: sha256(Buffer.from(DOC_B1)),
      });
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect.soft(shareSets(b.instance)).toHaveLength(bSetsBefore);
      expect.soft(sendRows(b.instance, localB).filter((send) => send.direction === "sent")).toHaveLength(bSentBefore);

      // A's copy is what it last sent: one fetched row naming C, one set to C alone, landed silently on C.
      expect.soft(fromA).toMatchObject({ delivered: true });
      const fetched = need(fromA?.sendId as string | undefined, "the fetch's send id");
      journey.fetched = fetched;
      const onA = need(
        sendRows(a.instance, formed.shareId).find((send) => send.send_id === fetched),
        "A's fetched row",
      );
      expect.soft(onA).toMatchObject({
        direction: "sent",
        reason: "fetch",
        state: "fetched",
        requester_participant_id: formed.participant[C],
      });
      expect
        .soft(
          shareSets(a.instance)
            .filter((set) => set.ref === fetched)
            .map((set) => set.peer_id),
        )
        .toEqual([sharePeerId(formed.shareId, formed.participant[C] ?? "")]);
      const onC = await until({
        what: "C received A's answer to its fetch",
        deadlineMs: WIRE_MS,
        read: () => sendRows(c.instance, localC).find((send) => send.send_id === fetched && send.state === "arrived"),
      });
      expect.soft(onC).toMatchObject({ reason: "fetch", sha256: sha256(Buffer.from(DOC_A2)) });
      const incoming = expectedIncoming(formed, formed.ownerParticipantId, fetched);
      expect.soft(onC.incoming_path).toBe(incoming);
      expect.soft(workspaceFileSha(need(journey.workspaces?.[C], "C's workspace"), incoming)).toBe(onC.sha256);

      // C's person takes it as it is: the copy now matches A's send.
      await writeAsPerson(c, need(journey.workspaces?.[C], "C's workspace"), copyPath[C] ?? "", DOC_A2);
      const after = await sendsList(c, chatC, formed.shareId);
      expect.soft(after.find((send) => send.sendId === fetched)?.sync).toBe("in_sync");
      expect.soft(after.find((send) => send.sendId === send5)?.sync).toBe("in_sync");
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "a removed member is refused by name by everyone it shared with",
    async () => {
      const formed = need(journey.formed, "the formed share");
      const proxyB = need(b.proxy, "B's proxy");
      const localC = formed.localId[C] ?? "";
      const chatA = formed.ownerChat;

      // B sends its copy to C while B's proxy holds every file request of the set (C fetches from B).
      const hold = proxyB.hold(
        (request) => request.method === "GET" && /^\/__files__\/xfer_[a-f0-9]{64}\/f\/\d+$/.test(request.path),
      );
      journey.hold = hold;
      const sent = await b.instance.rpc<{ ok?: boolean; send?: { sendId?: string } }>(SHARES_RPC_METHODS.send, {
        sessionKey: formed.chat[B],
        shareId: formed.shareId,
        filename: FILENAME,
        note: "B's last word before C leaves",
        to: [formed.participant[C]],
      });
      expect.soft(sent.ok).toBe(true);
      const send8 = need(sent.send?.sendId, "B's send id");
      await until({
        what: "B's proxy holds one of C's file requests",
        deadlineMs: WIRE_MS,
        read: () => hold.held() >= 1,
      });
      const inFlight = await until({
        what: "C's row for the held send reads fetching",
        deadlineMs: WIRE_MS,
        read: () => sendRows(c.instance, localC).find((send) => send.send_id === send8 && send.state === "fetching"),
      });

      const removed = await a.instance.rpc<{ ok?: boolean }>(SHARES_RPC_METHODS.rosterRemove, {
        shareId: formed.shareId,
        participantId: formed.participant[C],
      });
      expect.soft(removed.ok).toBe(true);
      await until({
        what: "A's and B's rosters moved on without C",
        deadlineMs: WIRE_MS,
        read: () =>
          rosterNumberOn(a, formed) === rosterNumberOn(b, formed) &&
          !rosterRows(b.instance, formed.localId[B] ?? "").some((row) => row.key_id === formed.senderKey[C]),
      });
      await until({
        what: "C's row reads removed",
        deadlineMs: WIRE_MS,
        read: () => shareRows(c.instance, formed.ownerKeyId, formed.shareId)[0]?.state === "removed",
      });
      journey.removed = {
        send8,
        setOnC: need(inFlight.set_id, "C's set id"),
        cProxyAfterRemoval: c.proxy?.requests.length ?? 0,
      };
      expect.soft(rosterRows(a.instance, formed.shareId).map((row) => row.key_id)).not.toContain(formed.senderKey[C]);
      const notices = async (member: MeshMember, chat: string) =>
        entriesOfType(await chatRows(member, chat), "share-notice").map((entry) => entry.data.event);
      expect.soft(await notices(a, chatA)).toContain("member-removed");
      expect.soft(await notices(b, formed.chat[B] ?? "")).toContain("member-left");
      expect.soft(await notices(c, formed.chat[C] ?? "")).toContain("removed");

      // B's component stops serving C: the held set is revoked by peer (D2, onShareMemberGone).
      await until({
        what: "B's set to C is no longer live",
        deadlineMs: WIRE_MS,
        read: () => {
          const set = shareSets(b.instance).find((entry) => entry.ref === send8);
          return set && !["offered", "fetching", "arrived"].includes(set.state);
        },
      });
      // C's person can send nothing on it, and nothing is offered.
      const setsOnC = shareSets(c.instance).length;
      const refused = await c.instance.rpc<{ ok?: boolean; code?: string }>(SHARES_RPC_METHODS.send, {
        sessionKey: formed.chat[C],
        shareId: formed.shareId,
        filename: FILENAME,
        note: "",
        to: "all",
      });
      expect.soft(refused).toMatchObject({ ok: false, code: "share_not_live" });
      expect.soft(shareSets(c.instance)).toHaveLength(setsOnC);
    },
    CASE_TIMEOUT_MS,
  );

  describe("the chat never crosses", () => {
    it(
      "a removed member's fetch and the next file request of its in-flight set are refused",
      async () => {
        const formed = need(journey.formed, "the formed share");
        const removed = need(journey.removed, "the removal of case 8");
        const hold = need(journey.hold, "B's proxy hold");
        // The one documented window has closed: B already holds the roster without C (case 8).
        expect
          .soft(rosterRows(b.instance, formed.localId[B] ?? "").map((row) => row.key_id))
          .not.toContain(formed.senderKey[C]);
        hold.release();
        journey.released = true;
        journey.hold = undefined;

        const localC = formed.localId[C] ?? "";
        await until({
          what: "C's in-flight set ended without arriving",
          deadlineMs: WIRE_MS,
          read: () => {
            const set = shareSets(c.instance).find((entry) => entry.set_id === removed.setOnC);
            return set && set.state !== "offered" && set.state !== "fetching" ? set : undefined;
          },
        });
        expect.soft(shareSets(c.instance).find((entry) => entry.set_id === removed.setOnC)?.state).not.toBe("arrived");
        expect
          .soft(sendRows(c.instance, localC).find((send) => send.send_id === removed.send8)?.state)
          .not.toBe("arrived");
        expect
          .soft(
            workspaceFileSha(
              need(journey.workspaces?.[C], "C's workspace"),
              expectedIncoming(formed, formed.participant[B] ?? "", removed.send8),
            ),
          )
          .toBeNull();
        const bytesDone = readRows<{ bytes_done: number }>(
          playerOneDb(c.instance),
          "SELECT bytes_done FROM instance_transfer_files WHERE set_id = ?",
          removed.setOnC,
        );
        expect.soft(bytesDone.every((row) => row.bytes_done === 0)).toBe(true);

        // C's real key, to B and to A: the same 401 every time, and nothing written (A39).
        const cIdentity = identityOf(c);
        const remote = {
          a: remotePeerRows(await chatRows(a, formed.ownerChat)).length,
          b: remotePeerRows(await chatRows(b, formed.chat[B] ?? "")).length,
        };
        const answers = [];
        for (const target of [b, a]) {
          answers.push(
            await postSigned({
              url: memberVerbUrl(target, formed.shareId, "fetch"),
              signer: cIdentity,
              body: { v: 1, requestId: randomUUID(), filename: FILENAME, rosterNumber: 1 },
            }),
            await postSigned({
              url: memberVerbUrl(target, formed.shareId, "message"),
              signer: cIdentity,
              body: {
                v: 1,
                messageId: randomUUID(),
                text: "still here",
                chain: { id: randomUUID(), hop: 0 },
                rosterNumber: 1,
                sentAt: Date.now(),
              },
            }),
          );
        }
        expect.soft(answers.map((answer) => answer.status)).toEqual([401, 401, 401, 401]);
        expect.soft(new Set(answers.map((answer) => answer.text)).size).toBe(1);
        expect.soft(answers[0]?.json).toEqual({ error: "not_on_roster" });
        expect.soft(remotePeerRows(await chatRows(a, formed.ownerChat))).toHaveLength(remote.a);
        expect.soft(remotePeerRows(await chatRows(b, formed.chat[B] ?? ""))).toHaveLength(remote.b);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "a second share in the owner's chat is sealed from the first",
      async () => {
        const formed = need(journey.formed, "the formed share");
        // A hold left by a case that failed before its release would park this case's own file requests.
        journey.hold?.release();
        journey.hold = undefined;
        need(journey.released, "the release of case 9");
        const wsA = formed.ownerWorkspace;
        const wsB = need(journey.workspaces?.[B], "B's workspace");
        const chatA = formed.ownerChat;

        const owned2 = await makeFilesShare(a, {
          chat: chatA,
          folder: FOLDER_2,
          filename: FILENAME,
          text: DOC_SHARE_2,
        });
        await askToJoin(b, owned2.link);
        await approveRequest(a, (await requestFrom(a, owned2.shareId, b)).requestId);
        const formed2 = await waitForFormed(mesh, a, owned2, [B]);
        journey.formed2 = formed2;
        const chatB2 = formed2.chat[B] ?? "";
        expect.soft(chatB2).not.toBe(formed.chat[B]);
        const tag1 = shareTag(formed.ownerKeyId, formed.shareId);
        const tag2 = shareTag(formed2.ownerKeyId, formed2.shareId);
        expect.soft(tag2).not.toBe(tag1);
        const joinOnB = need(
          sendRows(b.instance, formed2.localId[B] ?? "").find((send) => send.send_id === formed2.joinSendId[B]),
          "B's share-two join send",
        );
        expect.soft(joinOnB.incoming_path?.startsWith(`shared/${tag2}/`)).toBe(true);

        // B writes its share-two copy and sends it to A: it lands under share two's folder alone.
        const listingBefore = folderListing(wsA, `shared/${tag1}`);
        const bShare1Copy = workspaceFileSha(wsB, need(journey.copyPath?.[B], "B's copy"));
        const copy2 = need(
          (await shareViewOn(b, formed2.shareId))?.documents.find((doc) => doc.filename === FILENAME)?.local?.path,
          "B's share-two copy location",
        );
        await writeAsPerson(b, wsB, copy2, DOC_B_SHARE_2);
        const sent = await b.instance.rpc<{ ok?: boolean; send?: { sendId?: string } }>(SHARES_RPC_METHODS.send, {
          sessionKey: chatB2,
          shareId: formed2.shareId,
          filename: FILENAME,
          note: "",
          to: "all",
        });
        expect.soft(sent.ok).toBe(true);
        const send10 = need(sent.send?.sendId, "B's share-two send");
        const landed = await until({
          what: "A received B's share-two send",
          deadlineMs: WIRE_MS,
          read: () =>
            sendRows(a.instance, formed2.shareId).find((send) => send.send_id === send10 && send.state === "arrived"),
        });
        const incoming = expectedIncoming(formed2, formed2.participant[B] ?? "", send10);
        expect.soft(landed.incoming_path).toBe(incoming);
        expect.soft(incoming.startsWith(`shared/${tag2}/`)).toBe(true);
        expect.soft(workspaceFileSha(wsA, incoming)).toBe(sha256(Buffer.from(DOC_B_SHARE_2)));
        expect.soft(folderListing(wsA, `shared/${tag1}`)).toEqual(listingBefore);
        expect.soft(workspaceFileSha(wsB, need(journey.copyPath?.[B], "B's copy"))).toBe(bShare1Copy);

        // C's real key on share two: not on its roster, refused alike, nothing written (finding 32).
        const cIdentity = identityOf(c);
        const rowsOnA = sendRows(a.instance, formed2.shareId).length;
        const remoteOnA = remotePeerRows(await chatRows(a, chatA)).length;
        for (const target of [a, b]) {
          const words = await postSigned({
            url: memberVerbUrl(target, formed2.shareId, "message"),
            signer: cIdentity,
            body: {
              v: 1,
              messageId: randomUUID(),
              text: "let me in",
              chain: { id: randomUUID(), hop: 0 },
              rosterNumber: 1,
              sentAt: Date.now(),
            },
          });
          const send = await postSigned({
            url: memberVerbUrl(target, formed2.shareId, "announce"),
            signer: cIdentity,
            body: forgedSend({ filename: FILENAME, rosterNumber: 1, manifestOrigin: c.publicUrl }),
          });
          expect
            .soft([words.status, words.json?.error, send.status, send.json?.error])
            .toEqual([401, "not_on_roster", 401, "not_on_roster"]);
        }
        expect.soft(sendRows(a.instance, formed2.shareId)).toHaveLength(rowsOnA);
        expect.soft(remotePeerRows(await chatRows(a, chatA))).toHaveLength(remoteOnA);

        // The owner's side of finding 11: anyone-Always on share two wakes A's chat for share two only.
        const anyone = await personRpc<{ ok?: boolean }>(a.instance, SHARES_RPC_METHODS.rosterAlways, {
          sessionKey: chatA,
          shareId: formed2.shareId,
          senderKey: SHARE_WAKE_ANYONE,
          on: true,
        });
        expect.soft(anyone.ok).toBe(true);
        const capturesBefore = (await capturesOf(a, chatA)).length;
        const saidB1 = randomUUID().slice(0, 8);
        await scriptTurn(b, formed.chat[B] ?? "", [
          {
            type: "tool_call",
            name: "share",
            arguments: {
              action: "send",
              share: formed.shareId,
              to: [formed.ownerParticipantId],
              text: WORDS_B_SHARE_1,
            },
          },
          { type: "text", text: `said ${saidB1}` },
        ]);
        await personTypes(b, formed.chat[B] ?? "", "a word to A on share one", saidB1);
        await until({
          what: "A wrote B's share-one words as a passive row",
          deadlineMs: WIRE_MS,
          read: async () =>
            remotePeerRows(await chatRows(a, chatA)).some((row) => rowText(row).includes(WORDS_B_SHARE_1)),
        });
        await until({
          what: "A's wake card counts B's share-one words",
          deadlineMs: WIRE_MS,
          read: async () =>
            (await chatShares(a, chatA)).wake?.cards.some(
              (card) => card.senderInstanceKey === formed.senderKey[B] && card.messages >= 1,
            ),
        });
        await new Promise((resolve) => setTimeout(resolve, 20_000));
        expect
          .soft(await capturesOf(a, chatA), "share one's words start no turn in A's chat")
          .toHaveLength(capturesBefore);

        const wokeA = randomUUID().slice(0, 8);
        await scriptTurn(a, chatA, [{ type: "text", text: `woke ${wokeA}` }]);
        const saidB2 = randomUUID().slice(0, 8);
        await scriptTurn(b, chatB2, [
          {
            type: "tool_call",
            name: "share",
            arguments: {
              action: "send",
              share: formed2.shareId,
              to: [formed2.ownerParticipantId],
              text: WORDS_B_SHARE_2,
            },
          },
          { type: "text", text: `said ${saidB2}` },
        ]);
        await personTypes(b, chatB2, "a word to A on share two", saidB2);
        await waitForAssistantRow(a, chatA, wokeA, TURN_MS);
        const woken = (await capturesOf(a, chatA)).slice(capturesBefore);
        expect.soft(woken.length).toBeGreaterThanOrEqual(1);
        const text = capturedText(need(woken[0], "A's woken turn"));
        expect.soft(text).toContain(WORDS_B_SHARE_2);
        expect.soft(text).toContain(await markerOn(a, formed2.shareId, b));
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "nothing typed in the owner's share chat, or said in its reply, reaches another instance",
      async () => {
        need(journey.formed2, "the second share of case 10");
        await expectNothingCrossed();
      },
      CASE_TIMEOUT_MS,
    );
  });

  it(
    "an ended share stops everything after it, keeps the copies, and its link answers like no link",
    async () => {
      const formed = need(journey.formed, "the formed share");
      const formed2 = need(journey.formed2, "the second share");
      const removed = need(journey.removed, "the removal");
      const liveLinkBody = need(journey.liveLinkBody, "the link's answer of case 1");

      const ended = await a.instance.rpc<{ ok?: boolean; share?: ShareView }>(SHARES_RPC_METHODS.end, {
        shareId: formed.shareId,
      });
      expect.soft(ended).toMatchObject({ ok: true, share: expect.objectContaining({ state: "ended" }) });
      await until({
        what: "B reads share one ended",
        deadlineMs: WIRE_MS,
        read: () => shareRows(b.instance, formed.ownerKeyId, formed.shareId)[0]?.state === "ended",
      });
      expect
        .soft(entriesOfType(await chatRows(b, formed.chat[B] ?? ""), "share-notice").map((entry) => entry.data.event))
        .toContain("share-ended");
      expect.soft(shareRows(c.instance, formed.ownerKeyId, formed.shareId)[0]?.state).toBe("removed");
      expect
        .soft(
          (c.proxy?.requests ?? [])
            .slice(removed.cProxyAfterRemoval)
            .filter((request) => request.path.includes(formed.shareId)),
          "C, removed, is told nothing more about share one",
        )
        .toEqual([]);
      expect.soft(shareRows(a.instance, formed2.ownerKeyId, formed2.shareId)[0]?.state).toBe("active");
      expect.soft(shareRows(b.instance, formed2.ownerKeyId, formed2.shareId)[0]?.state).toBe("active");

      // The copies stay (PLAN rule 9): every incoming file a row still names is there with that row's hash.
      for (const member of [a, b, c]) {
        const localId = member === a ? formed.shareId : (formed.localId[member.name] ?? "");
        const ws = need(journey.workspaces?.[member.name], `${member.name}'s workspace`);
        for (const send of sendRows(member.instance, localId)) {
          if (send.direction === "received" && send.incoming_path) {
            expect
              .soft({
                path: send.incoming_path,
                sha: workspaceFileSha(ws, send.incoming_path),
              })
              .toEqual({
                path: send.incoming_path,
                sha: send.sha256,
              });
          }
        }
      }
      expect
        .soft(workspaceFileSha(need(journey.workspaces?.[B], "B's workspace"), need(journey.copyPath?.[B], "B's copy")))
        .toBe(sha256(Buffer.from(DOC_B7)));

      // HOSTILE: after the end, a member's send is refused at the owner and at the member's own side.
      const afterEnd = await postSigned({
        url: memberVerbUrl(a, formed.shareId, "announce"),
        signer: identityOf(b),
        body: forgedSend({
          filename: FILENAME,
          rosterNumber: rosterNumberOn(b, formed),
          manifestOrigin: b.publicUrl,
        }),
      });
      expect.soft({ status: afterEnd.status, error: afterEnd.json?.error }).toEqual({
        status: 403,
        error: "share_ended",
      });
      const bSend = await b.instance.rpc<{ ok?: boolean; code?: string }>(SHARES_RPC_METHODS.send, {
        sessionKey: formed.chat[B],
        shareId: formed.shareId,
        filename: FILENAME,
        note: "",
        to: "all",
      });
      expect.soft(bSend).toMatchObject({ ok: false, code: "share_not_live" });

      // The ended share's link answers exactly as a link nobody minted (D1).
      const endedLink = await joinLinkAnswer(formed.link);
      const unknown = await joinLinkAnswer(unknownLinkLike(formed.link));
      expect.soft(endedLink.body).toBe(unknown.body);
      expect.soft(endedLink.body).toBe(liveLinkBody);
      expect.soft(endedLink.status).toBe(unknown.status);
      expect.soft(endedLink.elapsedMs).toBeGreaterThanOrEqual(15);

      // The link's token: only its digest is kept, it is in no log of any instance, and no proxy carried it.
      const token = tokenOf(formed.link); // secret-scan-ok: cut from a link the run minted, not a literal
      expectNoHits(await findInInstance(a.instance, [token]), "the link's token on the owner");
      for (const member of [b, c]) {
        expectNoHits(
          (await findInInstance(member.instance, [token])).filter((hit) => hit.where.endsWith(".log")),
          `the link's token in ${member.name}'s logs`,
        );
        expectNoHits(findInProxy(member, [token]), `the link's token through ${member.name}'s proxy`);
      }
      await expectNothingCrossed();
    },
    CASE_TIMEOUT_MS,
  );
});

/** Finding 32's scan: the owner's chat secret, its reply and its folder names are nowhere on B or C. */
async function expectNothingCrossed(): Promise<void> {
  const needles = [CHAT_NONCE, REPLY_NONCE, FOLDER_1, FOLDER_2];
  // Not vacuous: the secret was typed and answered on the owner, and each scan finds what is really there.
  const formed = need(journey.formed, "the formed share");
  const ownerRows = await chatRows(a, formed.ownerChat);
  expect.soft(ownerRows.some((row) => row.role === "user" && rowText(row).includes(CHAT_NONCE))).toBe(true);
  expect.soft(ownerRows.some((row) => row.role === "assistant" && rowText(row).includes(REPLY_NONCE))).toBe(true);
  expect
    .soft((await findInInstance(a.instance, [CHAT_NONCE])).length, "the owner's scan finds its own secret")
    .toBeGreaterThan(0);
  expect
    .soft((await findInCaptures(a, [CHAT_NONCE])).length, "the owner's model was shown its secret")
    .toBeGreaterThan(0);
  expect.soft(findInProxy(b, [formed.shareId]).length, "B's proxy recorded the share's traffic").toBeGreaterThan(0);
  for (const member of [b, c]) {
    expectNoHits(findInProxy(member, needles), `what crossed ${member.name}'s proxy`);
    expectNoHits(await findInCaptures(member, needles), `what ${member.name}'s model was shown`);
    expectNoHits(await findInInstance(member.instance, needles), `what ${member.name} holds`);
  }
}
