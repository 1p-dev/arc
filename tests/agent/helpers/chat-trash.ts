import type { GatewayTestClient } from "openclaw-test";

const CHAT_TRASH_TYPE = "chat" as const;
const MAX_TREE_SYNC_ROUNDS = 8;
const ABORT_SETTLE_TIMEOUT_MS = 30_000;

type TrashTreeItem = {
  key: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  sessionId?: string;
  generationIds?: string[];
  agentId?: string;
  title?: string | null;
};

type SessionGroup = {
  activeKey?: string;
  members?: Array<{
    key?: string;
    sessionId?: string;
    agentId?: string;
    parentKey?: string;
    parentRelation?: "spawnedBy" | "parentSessionKey";
    childKeys?: string[];
    label?: string;
    displayName?: string;
  }>;
};

function sameKeys(expected: Iterable<string>, actual: Iterable<string>): boolean {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  return expectedSet.size === actualSet.size && [...expectedSet].every((key) => actualSet.has(key));
}

function orderTree(items: TrashTreeItem[], childrenFirst: boolean): TrashTreeItem[] {
  const byKey = new Map(items.map((item) => [item.key, item]));
  const depths = new Map<string, number>();
  const depth = (item: TrashTreeItem, visiting = new Set<string>()): number => {
    const cached = depths.get(item.key);
    if (cached !== undefined) return cached;
    if (visiting.has(item.key)) return 0;
    const parent = item.parentKey ? byKey.get(item.parentKey) : undefined;
    const value = parent ? depth(parent, new Set(visiting).add(item.key)) + 1 : 0;
    depths.set(item.key, value);
    return value;
  };

  return [...items].sort((left, right) => {
    const difference = depth(left) - depth(right);
    return (childrenFirst ? -difference : difference) || left.key.localeCompare(right.key);
  });
}

async function waitForAbortToSettle(client: GatewayTestClient, sessionKey: string): Promise<void> {
  const deadline = Date.now() + ABORT_SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const activity = await client.request<{
      activeRunId?: string | null;
      queuedRunPending?: boolean;
      acceptPending?: boolean;
      status?: string;
    }>("chat.activity", { sessionKey });
    if (
      activity.activeRunId === null &&
      activity.queuedRunPending !== true &&
      activity.acceptPending !== true &&
      activity.status !== "running"
    ) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`The test chat did not become idle after abort: ${sessionKey}`);
}

async function resolveTree(
  client: GatewayTestClient,
  requestedKey: string,
): Promise<{ rootKey: string; items: TrashTreeItem[] }> {
  let rootKey = requestedKey;
  let items: TrashTreeItem[] = [
    {
      key: requestedKey,
      parentKey: null,
      parentRelation: null,
    },
  ];
  let previousKeys = new Set(items.map((item) => item.key));

  for (let round = 0; round < MAX_TREE_SYNC_ROUNDS; round++) {
    for (const item of items) {
      await client.request("chat.abort", { sessionKey: item.key });
      await waitForAbortToSettle(client, item.key);
    }

    const group = await client.request<SessionGroup>("session_group.get", { key: rootKey });
    rootKey = group.activeKey?.trim() || rootKey;
    const byKey = new Map(
      (group.members ?? [])
        .filter((member) => typeof member.key === "string" && member.key.trim())
        .map((member) => [member.key!.trim(), member]),
    );
    const nextItems: TrashTreeItem[] = [];
    const seen = new Set<string>();
    const queue = [rootKey];

    while (queue.length > 0) {
      const key = queue.shift()!;
      if (seen.has(key)) continue;
      seen.add(key);
      const member = byKey.get(key);
      nextItems.push({
        key,
        parentKey: member?.parentKey?.trim() || null,
        parentRelation: member?.parentRelation ?? null,
        sessionId: member?.sessionId?.trim() || undefined,
        agentId: member?.agentId?.trim() || undefined,
        title: member?.displayName ?? member?.label ?? null,
      });
      for (const childKey of member?.childKeys ?? []) {
        if (typeof childKey === "string" && childKey.trim()) queue.push(childKey.trim());
      }
    }

    for (const item of nextItems) {
      if (item.sessionId) continue;
      const indexed = await client.request<{
        session?: { sessionId?: string; agentId?: string; title?: string | null } | null;
      }>("session_index.get", { sessionKey: item.key });
      const session = indexed.session;
      if (session?.sessionId?.trim()) item.sessionId = session.sessionId.trim();
      if (!item.agentId && session?.agentId?.trim()) item.agentId = session.agentId.trim();
      if (!item.title && session?.title) item.title = session.title;
    }

    items = nextItems;
    const currentKeys = new Set(items.map((item) => item.key));
    if (sameKeys(previousKeys, currentKeys)) return { rootKey, items };
    previousKeys = currentKeys;
  }

  throw new Error(`The linked test chat tree did not stabilise: ${requestedKey}`);
}

async function syncTrashTree(
  client: GatewayTestClient,
  requestedKey: string,
): Promise<{
  rootKey: string;
  moved: boolean;
  alreadyAbsent: boolean;
  items: TrashTreeItem[];
}> {
  const resolved = await resolveTree(client, requestedKey);
  const result = await client.request<{
    moved?: boolean;
    alreadyAbsent?: boolean;
    alreadyAbsentKeys?: string[];
    alreadyAbsentItems?: TrashTreeItem[];
    items?: TrashTreeItem[];
  }>("trash.move", {
    type: CHAT_TRASH_TYPE,
    key: resolved.rootKey,
    items: resolved.items,
  });

  if (result.alreadyAbsent === true) {
    const expectedKeys = resolved.items.map((item) => item.key);
    const absentKeys = (result.alreadyAbsentKeys ?? [])
      .filter((key): key is string => typeof key === "string")
      .map((key) => key.trim())
      .filter(Boolean);
    if (!sameKeys(expectedKeys, absentKeys)) {
      throw new Error(`The absent test chat tree could not be verified: ${resolved.rootKey}`);
    }

    const identities = new Map(
      (result.alreadyAbsentItems ?? [])
        .filter((item) => item && typeof item.key === "string" && item.key.trim())
        .map((item) => [item.key.trim(), item]),
    );
    if (!sameKeys(expectedKeys, identities.keys())) {
      throw new Error(`The absent test chat identities could not be verified: ${resolved.rootKey}`);
    }

    return {
      rootKey: resolved.rootKey,
      moved: false,
      alreadyAbsent: true,
      items: resolved.items.map((item) => ({
        ...item,
        ...identities.get(item.key),
        key: item.key,
      })),
    };
  }

  const items = Array.isArray(result.items) ? result.items : [];
  if (result.moved !== true || items.length === 0) {
    throw new Error(`The test chat was not moved to Trash: ${resolved.rootKey}`);
  }
  return { rootKey: resolved.rootKey, moved: true, alreadyAbsent: false, items };
}

async function cleanAlreadyAbsentTree(
  client: GatewayTestClient,
  tree: { rootKey: string; items: TrashTreeItem[] },
): Promise<void> {
  for (const item of orderTree(tree.items, true)) {
    if (!item.sessionId) throw new Error(`The absent test chat has no session ID: ${item.key}`);
    const result = await client.request<{
      storeVerified?: boolean;
      purgeVerified?: boolean;
      linksVerified?: boolean;
      purgeOutcome?: "deleted" | "already_absent" | "unverified";
    }>("sessions.delete", {
      key: item.key,
      purgeTranscript: true,
      sessionId: item.sessionId,
      internalDeleteKind: "stale_absent",
      ...(item.parentKey ? { parentKey: item.parentKey } : {}),
    });
    if (
      result.storeVerified !== true ||
      result.purgeVerified !== true ||
      result.linksVerified !== true ||
      result.purgeOutcome !== "already_absent"
    ) {
      throw new Error(`The absent test chat delete was not verified: ${item.key}`);
    }
  }

  const verifiedSessionKeys = tree.items.map((item) => item.key);
  const cleaned = await client.request<{ cleaned?: boolean; sessionKeys?: string[] }>(
    "trash.cleanupAbsent",
    {
      type: CHAT_TRASH_TYPE,
      key: tree.rootKey,
      items: tree.items,
      verifiedSessionKeys,
    },
  );
  if (cleaned.cleaned !== true || !sameKeys(verifiedSessionKeys, cleaned.sessionKeys ?? [])) {
    throw new Error(`The absent test chat catalogue cleanup was not verified: ${tree.rootKey}`);
  }
}

async function permanentlyDeleteTestChat(
  client: GatewayTestClient,
  sessionKey: string,
): Promise<void> {
  let tree = await syncTrashTree(client, sessionKey);
  if (tree.alreadyAbsent) {
    await cleanAlreadyAbsentTree(client, tree);
    return;
  }

  const verifiedSessionKeys = new Set<string>();
  let stable = false;
  for (let round = 0; round < MAX_TREE_SYNC_ROUNDS; round++) {
    const pending = orderTree(
      tree.items.filter((item) => !verifiedSessionKeys.has(item.key)),
      true,
    );
    for (const item of pending) {
      if (!item.sessionId) throw new Error(`The test chat has no session ID: ${item.key}`);
      if (!item.generationIds?.includes(item.sessionId)) {
        throw new Error(`The test chat Trash proof is incomplete: ${item.key}`);
      }
      const result = await client.request<{
        storeVerified?: boolean;
        purgeVerified?: boolean;
        linksVerified?: boolean;
        purgeOutcome?: "deleted" | "already_absent" | "unverified";
      }>("sessions.delete", {
        key: item.key,
        purgeTranscript: true,
        sessionId: item.sessionId,
        trashEntityType: CHAT_TRASH_TYPE,
        ...(item.parentKey ? { parentKey: item.parentKey } : {}),
      });
      if (
        result.storeVerified !== true ||
        result.purgeVerified !== true ||
        result.linksVerified !== true ||
        (result.purgeOutcome !== "deleted" && result.purgeOutcome !== "already_absent")
      ) {
        throw new Error(`The permanent test chat delete was not verified: ${item.key}`);
      }
      verifiedSessionKeys.add(item.key);
    }

    tree = await syncTrashTree(client, tree.rootKey);
    stable = tree.items.every((item) => verifiedSessionKeys.has(item.key));
    if (stable) break;
  }

  if (!stable) {
    throw new Error(`The test chat tree changed during permanent deletion: ${tree.rootKey}`);
  }

  const purged = await client.request<{ purged?: boolean; sessionKeys?: string[] }>("trash.purge", {
    type: CHAT_TRASH_TYPE,
    key: tree.rootKey,
    verifiedSessionKeys: [...verifiedSessionKeys],
  });
  if (purged.purged !== true || !sameKeys(verifiedSessionKeys, purged.sessionKeys ?? [])) {
    throw new Error(`The test chat Trash purge was not verified: ${tree.rootKey}`);
  }
}

export async function permanentlyDeleteTestChats(
  client: GatewayTestClient,
  sessionKeys: Iterable<string>,
): Promise<void> {
  const failures: Error[] = [];
  const uniqueKeys = new Set([...sessionKeys].map((key) => key.trim()).filter(Boolean));
  for (const sessionKey of uniqueKeys) {
    try {
      await permanentlyDeleteTestChat(client, sessionKey);
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} test chat cleanup operation(s) failed.`);
  }
}
