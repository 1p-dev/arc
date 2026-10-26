/**
 * Wire rows for the sharing UI tests, in core's and files-and-wake's shapes
 * (lanes/ui-chat.md "Wire shapes this lane reads"), and a fake gateway whose
 * `request` records each method and its params.
 */

import { vi } from "vitest";

export const SHARE_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_SHARE_ID = "22222222-2222-4222-8222-222222222222";
export const OWNER_PID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const JAKE_PID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const SAM_PID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
export const SESSION = "agent:mai:main:dash-1";

export function memberRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    participantId: JAKE_PID,
    senderKey: "key-jake",
    displayName: "Jake",
    installation: "Jake's Player One",
    agentName: "Atlas",
    host: "jake.example",
    isOwner: false,
    isSelf: false,
    joinedAt: 1_700_000_000_000,
    lastActiveAt: null,
    presence: "idle",
    avatarUrl: null,
    reached: true,
    ...overrides,
  };
}

export function selfOwnerRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return memberRow({
    participantId: OWNER_PID,
    senderKey: "key-self",
    displayName: "Felix",
    installation: "Mai",
    agentName: "Mai",
    host: "mai.example",
    isOwner: true,
    isSelf: true,
    ...overrides,
  });
}

export function shareRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    shareId: SHARE_ID,
    kind: "files",
    role: "owner",
    state: "active",
    name: "Lease",
    sessionKey: SESSION,
    askedFromSessionKey: null,
    agentId: "mai",
    ownerDisplayName: "Felix",
    ownerInstallation: "Mai",
    ownerHost: "mai.example",
    expiresAt: null,
    linkRotatedAt: null,
    hasLink: true,
    showPresence: true,
    rosterNumber: 2,
    members: [selfOwnerRow(), memberRow()],
    documents: [
      { filename: "agreement.md", state: "on", local: { workspaceId: "ws-1", path: "docs/agreement.md" }, addedBy: OWNER_PID, baseSha256: null },
    ],
    pendingRequests: 0,
    rev: 3,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    endedAt: null,
    ...overrides,
  };
}

export function requestRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: "req-1",
    shareId: SHARE_ID,
    shareName: "Lease",
    sessionKey: SESSION,
    displayName: "Sam",
    installation: "Sam's Player One",
    agentName: "Orbit",
    host: "sam.example",
    keyFingerprint: "abcd efgh ijkl mnop",
    claimedSender: null,
    avatarUrl: null,
    state: "pending",
    createdAt: 1_700_000_000_000,
    expiresAt: null,
    ...overrides,
  };
}

export type FakeGateway = {
  request: ReturnType<typeof vi.fn>;
  on: (event: string, handler: (payload: unknown) => void) => () => void;
  onStatus: (handler: (status: string) => void) => () => void;
  status: string;
  emit: (event: string, payload: unknown) => void;
  setStatus: (status: string) => void;
  calls: (method: string) => Array<Record<string, unknown>>;
};

/** A gateway whose answers come from `answer(method, params)`; unknown methods answer `{ ok: true }`. */
export function fakeGateway(
  answer: (method: string, params: Record<string, unknown>) => unknown = () => ({ ok: true }),
): FakeGateway {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const statusHandlers = new Set<(status: string) => void>();
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => ({
    ok: true,
    payload: await answer(method, params),
  }));
  const gateway: FakeGateway = {
    request,
    status: "connected",
    on: (event, handler) => {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
      return () => set.delete(handler);
    },
    onStatus: (handler) => {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },
    emit: (event, payload) => {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
    setStatus: (status) => {
      gateway.status = status;
      for (const handler of statusHandlers) handler(status);
    },
    calls: (method) =>
      request.mock.calls.filter((call) => call[0] === method).map((call) => (call[1] ?? {}) as Record<string, unknown>),
  };
  return gateway;
}
