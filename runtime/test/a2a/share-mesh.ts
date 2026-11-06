/**
 * The share mesh: N full Player One instances that share files by link and
 * nothing else (private-repo/1p/plans/shared-documents/details/lane-e2e.md, "The fixture").
 *
 * Every member is a real boot with its own harness provider, the two-instance
 * test mode and, when named in `behindProxy`, a recording proxy as its public
 * address, so every request any instance makes TO that member crosses the
 * proxy and is recorded (finding 32). No pairing, ever (PLAN.md ruling 1):
 * roster members are not peers (D3).
 *
 * A share is made the way people make one: the owner's person uploads a file,
 * opens it as a tab and makes the share from it; each joiner's person pastes
 * the link; the owner's person approves. The steps are exported one by one so
 * the journey can assert between them; `formShare` is all of them for a file
 * that only needs a formed share (the restart proof).
 *
 * ONE FILE, PAST THE SIZE RULE, FOR NOW. Every SQL statement against the share
 * tables lives here, so a renamed column is one edit; the readers and the
 * finding 32 scans would be `share-mesh-rows.ts`, which the lane plan asked
 * the coordinator for (question 2) and which is not granted yet. Split along
 * that line when it is.
 *
 * Names come from their owners (`sharing/types.ts`, `sharing/paths.ts`,
 * `sharing/labels.ts`, files-and-wake's purpose kind), never spelled here, so
 * a rename fails the type-check rather than a run in CI. A helper throws with
 * the step named; it asserts nothing.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { A2A_IDENTITY_DIRNAME, A2A_IDENTITY_FILENAME, loadA2aInstanceIdentity } from "../../src/a2a/identity.js";
import { signA2aRequest } from "../../src/a2a/request-auth.js";
import type { TestHarnessCapture, TestHarnessStep } from "../../src/agents/test-harness/scenario.js";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";
import { resolveOrchestrationDbPath } from "../../src/player-one-db/orchestration-store-path.js";
import { SHARE_FILES_PURPOSE_KIND } from "../../src/sharing/files/destination.js";
import type { ShareSendView } from "../../src/sharing/files/sends-view.js";
import type { ShareChatWakeState } from "../../src/sharing/files/wake-state.js";
import { shareMemberModelMarker } from "../../src/sharing/labels.js";
import { sendTag, shareIncomingFolder } from "../../src/sharing/paths.js";
import {
  SHARE_JOIN_PATH_PREFIX,
  SHARE_MEMBER_PATH_PREFIX,
  SHARES_RPC_METHODS,
  type ShareMemberVerb,
  type ShareMemberView,
  type ShareRequestView,
  type ShareSystemEntryType,
  type ShareView,
} from "../../src/sharing/types.js";
import {
  TEST_MODE_ENV,
  type Workspace,
  agentWorkspace,
  personRpcWhenConnected,
  playerOneDb,
  readRows,
  readStoppedInstanceRows,
  sha256,
  until,
} from "./file-transfer-steps.js";
import {
  HARNESS_RESPONSES_MODEL,
  type HarnessProvider,
  putHarnessScenario,
  readHarnessRequests,
  reserveHarnessProvider,
  waitForAssistantText,
  waitForResponsiveInstance,
} from "./harness-provider.js";
import { newestBootSummary, recordRunLine } from "./instance-process.js";
import { a2aLogTail, sessionKeysOf } from "./paired-conversation.js";
import { PROVISIONED_AGENT_ID, stopPeople } from "./pairing-steps.js";
import { personRpc } from "./person-client.js";
import { type PlayerOneInstance, startPlayerOneInstances, waitForProvisionedAgent } from "./player-one-instance.js";
import { type RecordedRequest, type RecordingProxy, startRecordingProxy } from "./recording-proxy.js";

// ---------------------------------------------------------------------------
// The mesh
// ---------------------------------------------------------------------------

export type ShareMeshOptions = {
  /** Two or three short, distinct names; they name homes and log lines. */
  names: string[];
  /** Also each boot's start timeout. */
  suiteTimeoutMs: number;
  /** Members whose public URL is a recording proxy. Never an owner (README.md, "a proxy in front of a pairing owner"). */
  behindProxy?: string[];
};

export type MeshMember = {
  name: string;
  instance: PlayerOneInstance;
  harness: HarnessProvider;
  /** What its roster address is (D3): its proxy's URL when it has one, else its own. */
  publicUrl: string;
  /** Records every request made TO this member. */
  proxy?: RecordingProxy;
};

export type ShareMesh = {
  members: MeshMember[];
  member: (name: string) => MeshMember;
  stop: (options?: { keepHome?: boolean }) => Promise<void>;
};

/** Share, transfer and A2A lines, and every warning: what a red mesh run is read from. */
const SHARE_LOG_LINES = /shar|transfer|a2a|"logLevelName":"(ERROR|WARN)"/i;

export function shareLogTail(instance: PlayerOneInstance, lines = 40): string {
  return a2aLogTail(instance, lines, SHARE_LOG_LINES);
}

/**
 * The installation's default route, pointed at this member's harness, so a
 * chat the RUNTIME makes (a member's share chat, at approval) answers from the
 * harness on its first turn, the join wake (lanes/e2e.md; Q26 keeps
 * `sessions.patch` as the fallback if the self-check says otherwise).
 */
async function routeDefaultToHarness(member: MeshMember): Promise<void> {
  const current = await member.instance.rpc<{ table?: Record<string, unknown> }>("routing.get", {});
  await member.instance.rpc("routing.set", {
    table: { ...current.table, default: { models: [HARNESS_RESPONSES_MODEL] } },
  });
}

/** A fresh chat with no model of its own answers from the harness, under its own key, exactly once. */
async function selfCheck(member: MeshMember): Promise<void> {
  const key = (await member.instance.rpc<{ key: string }>("sessions.create", { agentId: PROVISIONED_AGENT_ID })).key;
  const nonce = `mesh-check-${randomUUID().slice(0, 8)}`;
  await putHarnessScenario({
    origin: member.harness.origin,
    key,
    steps: [{ type: "text", text: `ready ${nonce}` }],
  });
  await waitForAssistantText({
    instance: member.instance,
    sessionKey: key,
    message: `self check ${nonce}`,
    idempotencyKey: nonce,
    contains: nonce,
    deadlineMs: 6 * 60 * 1000,
  });
  const seen = await readHarnessRequests({ origin: member.harness.origin, key });
  if (seen.length !== 1) {
    throw new Error(
      `share mesh setup step "self check" on "${member.name}": a new chat with no model of its own made ` +
        `${seen.length} harness requests under its key, not one: ${seen.map((capture) => capture.path).join(", ")}`,
    );
  }
}

export async function startShareMesh(options: ShareMeshOptions): Promise<ShareMesh> {
  const behind = new Set(options.behindProxy ?? []);
  // One provider per instance: instances on one port share one scenario space (harness-provider.ts).
  const harnesses = await Promise.all(options.names.map(async () => await reserveHarnessProvider()));
  const proxies = await Promise.all(
    options.names.map(async (name) => (behind.has(name) ? await startRecordingProxy() : undefined)),
  );
  const booted = await startPlayerOneInstances(
    options.names.map((name, index) => ({
      name,
      boot: "full" as const,
      startTimeoutMs: options.suiteTimeoutMs,
      env: ({ httpUrl }: { httpUrl: string }) => ({
        ...TEST_MODE_ENV,
        PLAYER_ONE_GATEWAY_PUBLIC_URL: proxies[index]?.url ?? httpUrl,
        ...harnesses[index]?.env,
      }),
    })),
  ).catch(async (error: unknown) => {
    await Promise.allSettled(proxies.map(async (proxy) => await proxy?.stop()));
    throw error;
  });
  const members: MeshMember[] = booted.instances.map((instance, index) => {
    const proxy = proxies[index];
    const harness = harnesses[index];
    if (!harness) {
      throw new Error(`share mesh: no harness was reserved for "${instance.name}"`);
    }
    proxy?.setTarget(instance.httpUrl);
    return {
      name: instance.name,
      instance,
      harness,
      publicUrl: proxy?.url ?? instance.httpUrl,
      ...(proxy ? { proxy } : {}),
    };
  });

  const stop = async (stopOptions?: { keepHome?: boolean }): Promise<void> => {
    if (stopOptions?.keepHome) {
      // Printed before the teardown: a teardown that throws still leaves the logs, and the paths are the point.
      console.error(
        `share mesh kept for diagnosis; gateway logs:\n${members.map((m) => `  ${m.name}: ${m.instance.logPath}`).join("\n")}`,
      );
    }
    // The people's clients first: a socket open when its gateway dies ends the test process (pairing-steps.ts).
    await stopPeople(...members.map((m) => m.instance));
    await Promise.allSettled([booted.stop(stopOptions), ...proxies.map(async (proxy) => await proxy?.stop())]);
  };

  try {
    await Promise.all(
      members.map(async (m) => {
        await waitForProvisionedAgent(m.instance, { agentId: PROVISIONED_AGENT_ID });
        // READY IS NOT IDLE on a full boot: skills-sync blocks the loop for minutes (harness-provider.ts).
        await waitForResponsiveInstance(m.instance);
      }),
    );
    for (const m of members) {
      recordRunLine(`[share-mesh ${m.name}] boot summary:\n${newestBootSummary(m.instance) || "(none written)"}`);
    }
    await Promise.all(members.map(routeDefaultToHarness));
    await Promise.all(members.map(selfCheck));
  } catch (error) {
    const tails = members
      .map(
        (m) =>
          `--- ${m.name} (${m.instance.logPath}): its last share, transfer and A2A lines ---\n${shareLogTail(m.instance)}`,
      )
      .join("\n");
    await stop({ keepHome: true });
    throw new Error(`share mesh setup failed: ${error instanceof Error ? error.message : String(error)}\n${tails}`, {
      cause: error,
    });
  }

  return {
    members,
    member: (name) => {
      const found = members.find((m) => m.name === name);
      if (!found) {
        throw new Error(`share mesh has no member "${name}"`);
      }
      return found;
    },
    stop,
  };
}

// ---------------------------------------------------------------------------
// The RPCs a person and an operator make
// ---------------------------------------------------------------------------

type Refusal = { code?: string; message?: string };

export type SharesListAnswer = { ok?: boolean; shares?: ShareView[]; wake?: ShareChatWakeState };
export type SendsListAnswer = {
  ok?: boolean;
  sends?: ShareSendView[];
  copies?: unknown[];
} & Refusal;

function okOrThrow<T extends { ok?: boolean }>(answer: T & Refusal, step: string): T {
  if (answer.ok !== true) {
    throw new Error(`share step "${step}" was refused: ${answer.code ?? "no code"} ${answer.message ?? ""}`.trim());
  }
  return answer;
}

/** Every share this member holds, in any role and state (`shares.list` with no chat). */
export async function sharesOf(member: MeshMember): Promise<ShareView[]> {
  return (await member.instance.rpc<SharesListAnswer>(SHARES_RPC_METHODS.list, {})).shares ?? [];
}

/** This member's view of one share, or undefined while it holds none. */
export async function shareViewOn(member: MeshMember, shareId: string): Promise<ShareView | undefined> {
  return (await sharesOf(member)).find((share) => share.shareId === shareId);
}

/** A chat's shares and its wake state (`shares.list { sessionKey }`, A16). */
export async function chatShares(member: MeshMember, sessionKey: string): Promise<SharesListAnswer> {
  return await member.instance.rpc<SharesListAnswer>(SHARES_RPC_METHODS.list, { sessionKey });
}

/** The share chat this member holds for a share, once it exists (D11). */
export async function shareChatOf(member: MeshMember, shareId: string, deadlineMs = 4 * 60 * 1000): Promise<string> {
  return await until({
    what: `"${member.name}" holds a share chat for ${shareId}`,
    deadlineMs,
    read: async () => (await shareViewOn(member, shareId))?.sessionKey ?? undefined,
  });
}

export async function sendsList(member: MeshMember, sessionKey: string, shareId: string): Promise<ShareSendView[]> {
  const answer = await member.instance.rpc<SendsListAnswer>(SHARES_RPC_METHODS.sendsList, {
    sessionKey,
    shareId,
  });
  return okOrThrow(answer, `shares.sends.list on ${member.name}`).sends ?? [];
}

/** The view member whose roster address is this mesh member's public address. */
export function viewMemberFor(view: ShareView, member: MeshMember): ShareMemberView | undefined {
  const host = new URL(member.publicUrl).host;
  return view.members.find((entry) => entry.host === host);
}

/** `[remote agent "..."]` for a roster member, exactly as its receiving runtime prints it (finding 5). */
export function foreignMarker(shareId: string, member: ShareMemberView): string {
  return shareMemberModelMarker(shareId, {
    participantId: member.participantId,
    profile: { displayName: member.displayName, installation: member.installation },
    agent: { name: member.agentName },
  });
}

// ---------------------------------------------------------------------------
// Making a share, joining it, forming it
// ---------------------------------------------------------------------------

export type OwnedShare = {
  shareId: string;
  /** With the share id, how every reader picks a row: a member's row key is local (finding 1). */
  ownerKeyId: string;
  ownerParticipantId: string;
  /** Never logged; compared only. */
  link: string;
  filename: string;
  /** The owner's copy, which stays where it was (D4). */
  ownerPath: string;
  ownerChat: string;
  ownerWorkspace: Workspace;
};

export type FormedShare = OwnedShare & {
  /** Member name to its share chat key; the owner's is its own chat. */
  chat: Record<string, string>;
  participant: Record<string, string>;
  /** The key id `shares.roster.always` takes (A23). */
  senderKey: Record<string, string>;
  /** Joiner name to its local row key for the share. */
  localId: Record<string, string>;
  /** Joiner name to the id of the join send it received. */
  joinSendId: Record<string, string>;
  /** The hash of the owner's copy each join send carried. */
  joinSha256: string;
};

/**
 * A web chat the person has talked in. A chat that `sessions.create` made and
 * nobody wrote in has no chat row yet, and a file tab needs one (`panels.open`
 * answers `no_chat`, measured on the first local run of the journey); the
 * person's first message and the agent's scripted answer make it.
 */
export async function openWebChat(member: MeshMember): Promise<string> {
  const chat = (await member.instance.rpc<{ key: string }>("sessions.create", { agentId: PROVISIONED_AGENT_ID })).key;
  const nonce = `chat-open-${randomUUID().slice(0, 8)}`;
  await scriptTurn(member, chat, [{ type: "text", text: `ready ${nonce}` }]);
  await personTypes(member, chat, "Here is the agreement we are working on.", nonce);
  return chat;
}

/** The owner's person makes a files share from one file tab of a chat. */
export async function makeFilesShare(
  owner: MeshMember,
  params: { folder: string; filename: string; text: string; chat?: string },
): Promise<OwnedShare> {
  const workspace = await agentWorkspace(owner.instance, PROVISIONED_AGENT_ID);
  const chat = params.chat ?? (await openWebChat(owner));
  const ownerPath = `${params.folder}/${params.filename}`;
  await writeAsPerson(owner, workspace, ownerPath, params.text);
  const opened = okOrThrow(
    await owner.instance.rpc<{ ok?: boolean; tabId?: string } & Refusal>("panels.open", {
      sessionKey: chat,
      kind: "file",
      title: params.filename,
      source: { workspaceId: workspace.id, path: ownerPath },
    }),
    "open the file tab",
  );
  const created = okOrThrow(
    await personRpc<{ ok?: boolean; share?: ShareView; link?: string | null } & Refusal>(
      owner.instance,
      SHARES_RPC_METHODS.create,
      { sessionKey: chat, kind: "files", documents: [{ tabId: opened.tabId }], expiresInDays: 30 },
    ),
    "shares.create",
  );
  const ownerView = created.share?.members.find((member) => member.isOwner);
  if (!created.share || !created.link || !ownerView) {
    throw new Error(`share step "shares.create" answered no share, link or owner: ${JSON.stringify(created.share)}`);
  }
  return {
    shareId: created.share.shareId,
    ownerKeyId: ownerView.senderKey,
    ownerParticipantId: ownerView.participantId,
    link: created.link,
    filename: params.filename,
    ownerPath,
    ownerChat: chat,
    ownerWorkspace: workspace,
  };
}

/** A joiner's person pastes the link (`shares.join`, person only): its row reads `asked`. */
export async function askToJoin(joiner: MeshMember, link: string): Promise<ShareView> {
  const joined = okOrThrow(
    await personRpc<{ ok?: boolean; kind?: string; share?: ShareView } & Refusal>(
      joiner.instance,
      SHARES_RPC_METHODS.join,
      { link, agentId: PROVISIONED_AGENT_ID },
    ),
    `shares.join on ${joiner.name}`,
  );
  if (!joined.share) {
    throw new Error(`share step "shares.join" on ${joiner.name} answered no share`);
  }
  return joined.share;
}

/** The owner's pending join requests for a share. */
export async function pendingRequests(owner: MeshMember, shareId: string): Promise<ShareRequestView[]> {
  const listed = await owner.instance.rpc<{ ok?: boolean; requests?: ShareRequestView[] } & Refusal>(
    SHARES_RPC_METHODS.requestsList,
    { shareId },
  );
  return (okOrThrow(listed, "shares.requests.list").requests ?? []).filter((request) => request.state === "pending");
}

/** The pending request a joiner made: its host is the joiner's public address (finding 20). */
export async function requestFrom(owner: MeshMember, shareId: string, joiner: MeshMember): Promise<ShareRequestView> {
  const host = new URL(joiner.publicUrl).host;
  return await until({
    what: `"${owner.name}" holds a pending request from "${joiner.name}"`,
    deadlineMs: 2 * 60 * 1000,
    read: async () => (await pendingRequests(owner, shareId)).find((request) => request.host === host),
  });
}

/** The owner's person approves (`shares.requests.answer`, person only). */
export async function approveRequest(owner: MeshMember, requestId: string): Promise<void> {
  okOrThrow(
    await personRpc<{ ok?: boolean } & Refusal>(owner.instance, SHARES_RPC_METHODS.requestsAnswer, {
      requestId,
      answer: "approve",
    }),
    "shares.requests.answer",
  );
}

/**
 * Wait until every instance holds the same roster, with every joiner on it,
 * and every joiner's join send of the document has arrived (L15).
 */
export async function waitForFormed(
  mesh: ShareMesh,
  owner: MeshMember,
  owned: OwnedShare,
  joiners: string[],
): Promise<FormedShare> {
  const ownerView = await until({
    what: `"${owner.name}" reached every joiner of ${owned.shareId} with its roster`,
    deadlineMs: 4 * 60 * 1000,
    read: async () => {
      const view = await shareViewOn(owner, owned.shareId);
      return view && view.members.length === joiners.length + 1 && view.members.every((m) => m.reached)
        ? view
        : undefined;
    },
  });
  const formed: FormedShare = {
    ...owned,
    chat: { [owner.name]: owned.ownerChat },
    participant: { [owner.name]: owned.ownerParticipantId },
    senderKey: { [owner.name]: owned.ownerKeyId },
    localId: {},
    joinSendId: {},
    joinSha256: "",
  };
  for (const name of joiners) {
    const joiner = mesh.member(name);
    const onRoster = viewMemberFor(ownerView, joiner);
    if (!onRoster) {
      throw new Error(`share step "formed": "${name}" is not on ${owner.name}'s roster by its public address`);
    }
    formed.participant[name] = onRoster.participantId;
    formed.senderKey[name] = onRoster.senderKey;
    await until({
      what: `"${name}" holds ${owned.shareId} active at roster ${ownerView.rosterNumber}`,
      deadlineMs: 4 * 60 * 1000,
      read: async () => {
        const view = await shareViewOn(joiner, owned.shareId);
        return view?.state === "active" && view.rosterNumber === ownerView.rosterNumber;
      },
    });
    formed.chat[name] = await shareChatOf(joiner, owned.shareId);
    const row = shareRows(joiner.instance, owned.ownerKeyId, owned.shareId)[0];
    if (!row) {
      throw new Error(`share step "formed": "${name}" has no share row for ${owned.shareId}`);
    }
    formed.localId[name] = row.local_id;
    const join = await until({
      what: `"${name}" received the owner's join send of ${owned.filename}`,
      deadlineMs: 5 * 60 * 1000,
      read: () =>
        sendRows(joiner.instance, row.local_id).find(
          (send) => send.direction === "received" && send.reason === "join" && send.state === "arrived",
        ),
    });
    formed.joinSendId[name] = join.send_id;
    formed.joinSha256 = join.sha256;
  }
  return formed;
}

/** All of it, for a file that only needs a formed share. */
export async function formShare(
  mesh: ShareMesh,
  params: { owner: string; joiners: string[]; folder: string; filename: string; text: string },
): Promise<FormedShare> {
  const owner = mesh.member(params.owner);
  const owned = await makeFilesShare(owner, params);
  for (const name of params.joiners) {
    await askToJoin(mesh.member(name), owned.link);
  }
  for (const name of params.joiners) {
    await approveRequest(owner, (await requestFrom(owner, owned.shareId, mesh.member(name))).requestId);
  }
  return await waitForFormed(mesh, owner, owned, params.joiners);
}

// ---------------------------------------------------------------------------
// Files as a person writes and reads them
// ---------------------------------------------------------------------------

/** A file put where a person's editor puts it: through the workspace upload RPC, as the person. */
export async function writeAsPerson(
  member: MeshMember,
  workspace: Workspace,
  relPath: string,
  text: string,
): Promise<string> {
  const bytes = Buffer.from(text, "utf8");
  await personRpcWhenConnected(member.instance, "workspace.files.upload", {
    workspaceId: workspace.id,
    path: relPath,
    contentBase64: bytes.toString("base64"),
  });
  return sha256(bytes);
}

/** A file's hash on disk, or null when there is none. */
export function fileShaAt(file: string): string | null {
  try {
    return sha256(fs.readFileSync(file));
  } catch {
    return null;
  }
}

/** A workspace file's hash on disk, or null when there is none. */
export function workspaceFileSha(workspace: Workspace, relPath: string): string | null {
  return fileShaAt(path.join(workspace.localPath, relPath));
}

export function workspaceFileText(workspace: Workspace, relPath: string): string | null {
  try {
    return fs.readFileSync(path.join(workspace.localPath, relPath), "utf8");
  } catch {
    return null;
  }
}

/** Every file under a workspace folder with its hash, for a before-and-after listing. */
export function folderListing(workspace: Workspace, relDir: string): Record<string, string> {
  const root = path.join(workspace.localPath, relDir);
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        out[path.relative(root, full)] = sha256(fs.readFileSync(full));
      }
    }
  };
  walk(root);
  return out;
}

/** Where a send lands on its receiver: `shared/<shareTag>/incoming/<memberTag>/<sendTag>/<filename>` (D4). */
export function expectedIncoming(
  share: { ownerKeyId: string; shareId: string; filename: string },
  senderParticipantId: string,
  sendId: string,
): string {
  return `${shareIncomingFolder(share.ownerKeyId, share.shareId, senderParticipantId, sendId)}/${share.filename}`;
}

/** A send's transport snapshot on its sender (D15): `<state>/sharing/outbox/<sendTag>/snapshot`. */
export function outboxSnapshotPath(
  instance: PlayerOneInstance,
  share: { ownerKeyId: string; shareId: string },
  senderParticipantId: string,
  sendId: string,
): string {
  return path.join(
    instance.stateDir,
    "sharing",
    "outbox",
    sendTag(share.ownerKeyId, share.shareId, senderParticipantId, sendId),
    "snapshot",
  );
}

/** Every snapshot in an instance's outbox, by tag, with its hash. */
export function outboxSnapshots(instance: PlayerOneInstance): Array<{ tag: string; sha256: string }> {
  const root = path.join(instance.stateDir, "sharing", "outbox");
  let tags: string[] = [];
  try {
    tags = fs.readdirSync(root).filter((name) => /^[a-f0-9]{16}$/.test(name));
  } catch {
    return [];
  }
  return tags.flatMap((tag) => {
    try {
      return [{ tag, sha256: sha256(fs.readFileSync(path.join(root, tag, "snapshot"))) }];
    } catch {
      return [];
    }
  });
}

// ---------------------------------------------------------------------------
// Turns and transcripts
// ---------------------------------------------------------------------------

export type ChatRow = {
  role?: string;
  toolName?: string;
  content?: string | Array<{ type?: string; text?: string }>;
  provenance?: {
    kind?: string;
    sourceChannel?: string;
    remoteAuthor?: { kind?: string; displayName?: string; peerId?: string };
  };
  playerOneSystem?: { type?: string; data?: Record<string, unknown> };
};

export function rowText(row: ChatRow): string {
  if (typeof row.content === "string") {
    return row.content;
  }
  return Array.isArray(row.content) ? row.content.map((part) => part?.text ?? "").join("\n") : "";
}

export async function chatRows(member: MeshMember, sessionKey: string): Promise<ChatRow[]> {
  return (
    (
      await member.instance.rpc<{ messages?: ChatRow[] }>("chat.history", {
        sessionKey,
        limit: 400,
      })
    ).messages ?? []
  );
}

export function entriesOfType(
  rows: ChatRow[],
  type: ShareSystemEntryType,
): Array<{ data: Record<string, unknown>; text: string }> {
  return rows.flatMap((row) =>
    row.playerOneSystem?.type === type ? [{ data: row.playerOneSystem.data ?? {}, text: rowText(row) }] : [],
  );
}

/** What the `share` tool answered in a chat, oldest first; a first call answers under `tools_load` (agent-tool-pairing). */
export function shareToolAnswers(rows: ChatRow[]): Array<Record<string, unknown>> {
  return rows
    .filter((row) => row.role === "toolResult" && (row.toolName === "share" || row.toolName === "tools_load"))
    .map((row) => parseToolAnswer(rowText(row)));
}

/** A tool answer's JSON, from its whole text or from its outermost braces; the raw text when neither parses. */
function parseToolAnswer(text: string): Record<string, unknown> {
  for (const candidate of [text, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not JSON as a whole; the next candidate is the braces inside it.
    }
  }
  return { text };
}

/** Script the next provider requests under one chat on this member's own harness. */
export async function scriptTurn(member: MeshMember, sessionKey: string, steps: TestHarnessStep[]): Promise<void> {
  await putHarnessScenario({ origin: member.harness.origin, key: sessionKey, steps });
}

export async function capturesOf(member: MeshMember, key: string): Promise<TestHarnessCapture[]> {
  return await readHarnessRequests({ origin: member.harness.origin, key });
}

/** Every string a capture's request carried, joined: what the model was shown, unescaped. */
export function capturedText(capture: TestHarnessCapture): string {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      out.push(value);
    } else if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(walk);
    }
  };
  walk(capture.body);
  return out.join("\n");
}

/** The person types, and the scripted turn's answer (carrying `contains`) is waited for in the transcript. */
export async function personTypes(
  member: MeshMember,
  sessionKey: string,
  message: string,
  contains: string,
): Promise<void> {
  await waitForAssistantText({
    instance: member.instance,
    sessionKey,
    message,
    idempotencyKey: `mesh-${randomUUID()}`,
    contains,
    deadlineMs: 6 * 60 * 1000,
    describeFailure: async () => `--- ${member.name}'s share lines ---\n${shareLogTail(member.instance)}`,
  });
}

/** A turn the RUNTIME started: wait for its scripted answer in the transcript. */
export async function waitForAssistantRow(
  member: MeshMember,
  sessionKey: string,
  contains: string,
  deadlineMs = 6 * 60 * 1000,
): Promise<void> {
  await until({
    what: `"${member.name}" answered "${contains}" in ${sessionKey}`,
    deadlineMs,
    read: async () =>
      (await chatRows(member, sessionKey)).some((row) => row.role === "assistant" && rowText(row).includes(contains)),
  });
}

// ---------------------------------------------------------------------------
// Readers: every statement against the share tables (schema 57, core's section of LOG.md)
// ---------------------------------------------------------------------------

export type ShareRow = {
  local_id: string;
  share_id: string;
  role: string;
  state: string;
  name: string;
  local_session_key: string | null;
  roster_number: number;
  link_digest: string | null;
  self_participant_id: string | null;
  owner_participant_id: string | null;
  owner_key_id: string;
};

/** Selected by owner key AND wire id, never the wire id alone (finding 1). */
export function shareRows(instance: PlayerOneInstance, ownerKeyId: string, shareId: string): ShareRow[] {
  return readRows<ShareRow>(
    playerOneDb(instance),
    `SELECT local_id, share_id, role, state, name, local_session_key, roster_number, link_digest,
            self_participant_id, owner_participant_id, owner_key_id
       FROM shares WHERE owner_key_id = ? AND share_id = ?`,
    ownerKeyId,
    shareId,
  );
}

export type RosterRow = {
  participant_id: string;
  key_id: string;
  address: string;
  is_owner: number;
  is_self: number;
  acked_roster_number: number;
};
export function rosterRows(instance: PlayerOneInstance, shareLocalId: string): RosterRow[] {
  return readRows<RosterRow>(
    playerOneDb(instance),
    "SELECT participant_id, key_id, address, is_owner, is_self, acked_roster_number FROM share_roster WHERE share_local_id = ?",
    shareLocalId,
  );
}

export type RequestRow = {
  request_id: string;
  state: string;
  asker_key_id: string;
  asker_address: string;
  participant_id: string | null;
};
export function requestRows(instance: PlayerOneInstance, shareLocalId: string): RequestRow[] {
  return readRows<RequestRow>(
    playerOneDb(instance),
    "SELECT request_id, state, asker_key_id, asker_address, participant_id FROM share_requests WHERE share_local_id = ? ORDER BY created_at",
    shareLocalId,
  );
}

export type DocumentRow = {
  filename: string;
  state: string;
  workspace_id: string | null;
  path: string | null;
  base_sha256: string | null;
  added_by_participant_id: string;
};
export function documentRows(instance: PlayerOneInstance, shareLocalId: string): DocumentRow[] {
  return readRows<DocumentRow>(
    playerOneDb(instance),
    "SELECT filename, state, workspace_id, path, base_sha256, added_by_participant_id FROM share_documents WHERE share_local_id = ?",
    shareLocalId,
  );
}

export type SendRow = {
  send_id: string;
  sender_participant_id: string;
  direction: "sent" | "received";
  filename: string;
  note: string;
  details_json: string | null;
  sha256: string;
  built_on_sha256: string | null;
  reason: "send" | "fetch" | "join";
  requester_participant_id: string | null;
  recipients_json: string | null;
  set_id: string | null;
  incoming_path: string | null;
  state: string;
  waiting: number;
  created_at: number;
};
export function sendRows(instance: PlayerOneInstance, shareLocalId: string): SendRow[] {
  return readRows<SendRow>(
    playerOneDb(instance),
    `SELECT send_id, sender_participant_id, direction, filename, note, details_json, sha256, built_on_sha256, reason,
            requester_participant_id, recipients_json, set_id, incoming_path, state, waiting, created_at
       FROM share_sends WHERE share_local_id = ? ORDER BY created_at, rowid`,
    shareLocalId,
  );
}

export type ChatWakeRow = {
  share_local_id: string;
  sender_instance_key: string;
  always: number;
  waiting_messages: number;
  waiting_since: number | null;
};
export function chatWakeRows(instance: PlayerOneInstance, sessionKey: string): ChatWakeRow[] {
  return readRows<ChatWakeRow>(
    playerOneDb(instance),
    "SELECT share_local_id, sender_instance_key, always, waiting_messages, waiting_since FROM share_chat_wake WHERE local_session_key = ?",
    sessionKey,
  );
}

export type ChatBudgetRow = {
  day_count: number;
  last_remote_start_at: number | null;
  day_window_started_at: number | null;
  day_limit: number | null;
};
export function chatBudgetRow(instance: PlayerOneInstance, sessionKey: string): ChatBudgetRow | undefined {
  return readRows<ChatBudgetRow>(
    playerOneDb(instance),
    "SELECT day_count, last_remote_start_at, day_window_started_at, day_limit FROM share_chat_budget WHERE local_session_key = ?",
    sessionKey,
  )[0];
}

export type ShareSetRow = {
  set_id: string;
  direction: string;
  peer_id: string;
  purpose_ref: string;
  ref: string | null;
  state: string;
  receipt_state: string;
};
const SHARE_SETS_SQL =
  "SELECT set_id, direction, peer_id, purpose_ref, ref, state, receipt_state FROM instance_transfer_sets WHERE purpose_kind = ? ORDER BY rowid";
/** The instance's own transfer rows for share sets (D2). */
export function shareSets(instance: PlayerOneInstance): ShareSetRow[] {
  return readRows<ShareSetRow>(playerOneDb(instance), SHARE_SETS_SQL, SHARE_FILES_PURPOSE_KIND);
}

/** The same rows, from a database whose instance was killed (the WAL a SIGKILL leaves needs a writer connection). */
export function shareSetsOfStopped(instance: PlayerOneInstance): ShareSetRow[] {
  return readStoppedInstanceRows<ShareSetRow>(instance, SHARE_SETS_SQL, SHARE_FILES_PURPOSE_KIND);
}

export function sendRowsOfStopped(instance: PlayerOneInstance, shareLocalId: string): SendRow[] {
  return readStoppedInstanceRows<SendRow>(
    instance,
    "SELECT * FROM share_sends WHERE share_local_id = ? ORDER BY created_at, rowid",
    shareLocalId,
  );
}

export type TransferFileRow = { file_index: number; state: string; bytes_done: number };
export function transferFilesOfStopped(instance: PlayerOneInstance, setId: string): TransferFileRow[] {
  return readStoppedInstanceRows<TransferFileRow>(
    instance,
    "SELECT file_index, state, bytes_done FROM instance_transfer_files WHERE set_id = ? ORDER BY file_index",
    setId,
  );
}

export type BellRow = { id: string; dedupeKey: string; status: string; question: string };
/** The operator's bell rows for share join requests, in `jobs/orchestration.db` (finding 19). */
export function shareBellRows(instance: PlayerOneInstance, dedupeKey: string): BellRow[] {
  return readRows<BellRow>(
    resolveOrchestrationDbPath({ stateDir: instance.stateDir }),
    "SELECT id, dedupeKey, status, question FROM operator_requests WHERE dedupeKey = ?",
    dedupeKey,
  );
}

/** Key ids of the paired peers this instance holds; a mesh member's key here is a pairing that must not exist (D3). */
export function peerKeyIds(instance: PlayerOneInstance): string[] {
  return readRows<{ key_id: string }>(playerOneDb(instance), "SELECT key_id FROM a2a_peers WHERE is_self = 0").map(
    (row) => row.key_id,
  );
}

// ---------------------------------------------------------------------------
// Scans (finding 32): every hit says where, so a failure names where the bytes went
// ---------------------------------------------------------------------------

export type ScanHit = { needle: string; where: string };

function scanDatabase(file: string, needles: readonly string[]): ScanHit[] {
  const hits: ScanHit[] = [];
  const { DatabaseSync } = requireNodeSqlite();
  let db: InstanceType<typeof DatabaseSync>;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    return [{ needle: "(unread)", where: `${file}: could not be opened` }];
  }
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      let rows: Array<Record<string, unknown>> = [];
      try {
        rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as Array<Record<string, unknown>>;
      } catch {
        continue;
      }
      for (const row of rows) {
        for (const [column, value] of Object.entries(row)) {
          const text =
            typeof value === "string"
              ? value
              : value instanceof Uint8Array
                ? Buffer.from(value).toString("latin1")
                : null;
          for (const needle of needles) {
            if (text?.includes(needle)) {
              hits.push({ needle, where: `${file}: ${name}.${column}` });
            }
          }
        }
      }
    }
  } finally {
    db.close();
  }
  return hits;
}

/**
 * Every row of every database (row by row, so an overflow page never splits a
 * needle and the WAL's committed rows are seen) and the raw bytes of every
 * file under the instance's home, its WAL files included.
 *
 * ASYNCHRONOUS ON PURPOSE. The synchronous walk held this process's event loop
 * for over a minute on the NAS battery runners' disks, longer than a gateway
 * client's dead-connection limit (twice the 31 s tick). When it ended, every
 * open client's tick watch ran before the ticks waiting in its socket were
 * read, and each closed its own healthy connection: the RPC in flight failed
 * with "gateway closed (4000): tick timeout" and the next case with "gateway
 * not connected" (run 40423722304). Each read now yields, so the clients keep
 * their ticks. The roots nest (the home holds the state dir and the config
 * home), so a directory is walked once, not once per root.
 */
export async function findInInstance(instance: PlayerOneInstance, needles: readonly string[]): Promise<ScanHit[]> {
  const hits: ScanHit[] = [];
  const buffers = needles.map((needle) => ({ needle, bytes: Buffer.from(needle, "utf8") }));
  const walked = new Set<string>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (walked.has(dir)) {
      return;
    }
    walked.add(dir);
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 24) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (entry.name.endsWith(".db")) {
        hits.push(...scanDatabase(full, needles));
      }
      let bytes: Buffer;
      try {
        bytes = await fs.promises.readFile(full);
      } catch {
        continue;
      }
      for (const { needle, bytes: wanted } of buffers) {
        if (bytes.includes(wanted)) {
          hits.push({ needle, where: full });
        }
      }
    }
  };
  const roots = [instance.homeDir, instance.stateDir, instance.configHome, instance.workspacesDir];
  for (const root of new Set(roots.map((root) => path.resolve(root)))) {
    await walk(root, 0);
  }
  // A root spelled differently from the path the walk reached it by is walked
  // twice; a hit seen through both is one hit.
  return [...new Map(hits.map((hit) => [`${hit.needle}\0${hit.where}`, hit])).values()];
}

/** Every capture this member's harness holds, under every chat it lists and the "all" window. */
export async function findInCaptures(member: MeshMember, needles: readonly string[]): Promise<ScanHit[]> {
  const keys = new Set(["all", ...sessionKeysOf(await member.instance.rpc("sessions.list", { limit: 500 }))]);
  const hits: ScanHit[] = [];
  for (const key of keys) {
    for (const capture of await capturesOf(member, key)) {
      const text = JSON.stringify(capture);
      for (const needle of needles) {
        if (text.includes(needle)) {
          hits.push({ needle, where: `${member.name} harness capture ${capture.id} under ${key}` });
        }
      }
    }
  }
  return hits;
}

/** Every request this member's proxy recorded: path, headers and body. */
export function findInProxy(member: MeshMember, needles: readonly string[]): ScanHit[] {
  return (member.proxy?.requests ?? []).flatMap((request) => {
    const text = `${request.method} ${request.path}\n${JSON.stringify(request.headers)}\n${request.body}`;
    return needles
      .filter((needle) => text.includes(needle))
      .map((needle) => ({
        needle,
        where: `${member.name} proxy: ${request.method} ${request.path} at ${request.atMs}`,
      }));
  });
}

// ---------------------------------------------------------------------------
// The wire, for the hostile rows
// ---------------------------------------------------------------------------

export type MemberIdentity = { keyId: string; publicKey: string; privateKeyPem: string };

/** A member's own A2A identity, read from its state dir. Never minted: a missing file is a broken step. */
export function identityOf(member: MeshMember): MemberIdentity {
  const file = path.join(member.instance.stateDir, A2A_IDENTITY_DIRNAME, A2A_IDENTITY_FILENAME);
  if (!fs.existsSync(file)) {
    throw new Error(`"${member.name}" has no A2A identity yet at ${file}`);
  }
  const loaded = loadA2aInstanceIdentity(file);
  if (!loaded.ok) {
    throw new Error(`"${member.name}"'s A2A identity cannot be read: ${loaded.detail}`);
  }
  return loaded.identity;
}

export function memberVerbUrl(target: MeshMember, shareId: string, verb: ShareMemberVerb): string {
  return `${target.publicUrl}${SHARE_MEMBER_PATH_PREFIX}${shareId}/${verb}`;
}

export type WireAnswer = { status: number; text: string; json: Record<string, unknown> | null };

/**
 * One request signed as a real member, with its own key or another key's id,
 * and a chosen nonce when the row replays one. The URL is the target's public
 * address, so the signature covers the authority the target answers for.
 */
export async function postSigned(params: {
  url: string;
  body: unknown;
  signer: MemberIdentity;
  keyId?: string;
  nonce?: string;
}): Promise<WireAnswer> {
  const body = JSON.stringify(params.body);
  const headers = await signA2aRequest({
    method: "POST",
    url: params.url,
    body,
    keyId: params.keyId ?? params.signer.keyId,
    privateKeyPem: params.signer.privateKeyPem,
    ...(params.nonce ? { nonce: params.nonce } : {}),
  });
  const response = await fetch(params.url, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    json = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

/** A link's GET: status, the exact body, and how long it took (D1's floor). */
export async function joinLinkAnswer(url: string): Promise<{ status: number; body: string; elapsedMs: number }> {
  const startedAt = performance.now();
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  const body = await response.text();
  return { status: response.status, body, elapsedMs: performance.now() - startedAt };
}

/** The link with its token swapped for another of the same shape: a link nobody minted. */
export function unknownLinkLike(link: string): string {
  const at = link.indexOf(SHARE_JOIN_PATH_PREFIX);
  const token = link.slice(at + SHARE_JOIN_PATH_PREFIX.length); // secret-scan-ok: cut from a link the run minted, not a literal
  const fresh = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  return `${link.slice(0, at + SHARE_JOIN_PATH_PREFIX.length)}${fresh.slice(0, token.length)}`;
}

export function tokenOf(link: string): string {
  return link.slice(link.indexOf(SHARE_JOIN_PATH_PREFIX) + SHARE_JOIN_PATH_PREFIX.length);
}

/** The key id a recorded request was signed with, from its `signature-input`. */
export function signerKeyIdOf(request: RecordedRequest): string | null {
  const input = request.headers["signature-input"];
  const text = Array.isArray(input) ? input.join(",") : (input ?? "");
  return /keyid="([^"]+)"/.exec(text)?.[1] ?? null;
}

/** A recorded request's JSON body, or null. */
export function bodyOf(request: RecordedRequest): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(request.body);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
