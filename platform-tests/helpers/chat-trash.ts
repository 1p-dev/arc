import type { GatewayTestClient } from "player-one-test";

const CHAT_TRASH_TYPE = "chat" as const;
const MAX_TREE_SYNC_ROUNDS = 8;
const ABORT_SETTLE_TIMEOUT_MS = 30_000;

type TrashTreeItem = {
  type?: string;
  key: string;
  sessionKey?: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  sessionId?: string;
  generationIds?: string[];
  lineageStatus?: "complete" | "current_absent" | "ambiguous" | "probe_error";
  agentId?: string;
  projectId?: string;
  title?: string | null;
};

export type EmptyGenerationRecoveryTreeItem = Readonly<{
  key: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  sessionId: string;
  generationIds: readonly string[];
  agentId: string;
  projectId: string;
}>;

export type EmptyGenerationMaterialisationContext = Readonly<{
  client: GatewayTestClient;
  rootKey: string;
  projectId: string;
  agentId: string;
  sessionId: string;
  items: readonly EmptyGenerationRecoveryTreeItem[];
}>;

export type EmptyGenerationRecoveryOptions = Readonly<{
  projectId: string;
  materialiseWithDeterministicFake: (
    context: EmptyGenerationMaterialisationContext,
  ) => Promise<void>;
}>;

export type EmptyGenerationRecoveryResult = Readonly<{
  recoveredRootKeys: string[];
}>;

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

/**
 * Why the cleanup failed, not just how many did. An AggregateError prints only
 * its own message, so a caller saw "1 test chat cleanup operation(s) failed"
 * and had to reach into the error to learn anything -- which is how a chat the
 * runtime was refusing for a nameable reason read as an unexplained failure
 * (#550). The reasons are folded into the summary, deepest first.
 */
function describeCleanupFailures(failures: readonly Error[]): string {
  const reasons = failures.flatMap((failure) =>
    failure instanceof AggregateError
      ? failure.errors.map((inner) => (inner instanceof Error ? inner.message : String(inner)))
      : [failure.message],
  );
  const unique = [...new Set(reasons.map((reason) => reason.trim()).filter(Boolean))];
  return unique.length > 0 ? ` ${unique.join(" | ")}` : "";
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
    throw new AggregateError(
      failures,
      `${failures.length} test chat cleanup operation(s) failed.${describeCleanupFailures(failures)}`,
    );
  }
}

const EMPTY_CURRENT_GENERATION_REFUSAL =
  "Stale chat cleanup stopped before runtime cleanup: " +
  "stale_absent_transcript_unverified:lineage_complete";
const EMPTY_CATALOGUE_GENERATION_REFUSAL =
  /^The current chat catalogue generation changed from ([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) to ; permanent deletion was refused\.$/u;

type EmptyCurrentGenerationRefusal =
  | Readonly<{ kind: "lineage_absent" }>
  | Readonly<{ kind: "catalogue_empty"; sessionId: string }>;

function errorValue(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseEmptyCurrentGenerationRefusal(error: unknown): EmptyCurrentGenerationRefusal | null {
  if (!(error instanceof Error) || error instanceof AggregateError) return null;
  if (error.message === EMPTY_CURRENT_GENERATION_REFUSAL) {
    return Object.freeze({ kind: "lineage_absent" });
  }
  const catalogueMatch = EMPTY_CATALOGUE_GENERATION_REFUSAL.exec(error.message);
  if (catalogueMatch?.[0] !== error.message || !catalogueMatch[1]) return null;
  return Object.freeze({ kind: "catalogue_empty", sessionId: catalogueMatch[1] });
}

function requiredText(value: unknown, message: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(message);
  return value.trim();
}

function validateRecoveryTree(
  values: unknown[],
  rootKey: string,
  projectId: string,
): EmptyGenerationRecoveryTreeItem[] {
  if (values.length === 0) throw new Error(`The Trash recovery tree is missing: ${rootKey}`);
  const seenKeys = new Set<string>();
  const sessionOwners = new Map<string, string>();
  const generationOwners = new Map<string, string>();
  const items = values.map((value, index): EmptyGenerationRecoveryTreeItem => {
    if (!isRecord(value)) throw new Error(`The Trash recovery item at index ${index} is invalid.`);
    const key = requiredText(value.key, `The Trash recovery item at index ${index} has no key.`);
    if (seenKeys.has(key)) throw new Error(`The Trash recovery tree has a duplicate key: ${key}`);
    seenKeys.add(key);
    if (value.type !== CHAT_TRASH_TYPE) {
      throw new Error(`The Trash recovery item has an unsupported type: ${key}`);
    }
    if (value.sessionKey !== key) {
      throw new Error(`The Trash recovery item has a mismatched session key: ${key}`);
    }
    const itemProjectId = requiredText(
      value.projectId,
      `The Trash recovery item has no project identity: ${key}`,
    );
    if (itemProjectId !== projectId) {
      throw new Error(
        `The Trash recovery item does not belong to the dedicated test project: ${key}`,
      );
    }
    const sessionId = requiredText(
      value.sessionId,
      `The Trash recovery item has no session identity: ${key}`,
    );
    const sessionOwner = sessionOwners.get(sessionId);
    if (sessionOwner) {
      throw new Error(
        `The Trash recovery tree reuses session identity ${sessionId} for ${sessionOwner} and ${key}`,
      );
    }
    sessionOwners.set(sessionId, key);
    const agentId = requiredText(
      value.agentId,
      `The Trash recovery item has no agent identity: ${key}`,
    );
    if (!key.startsWith(`agent:${agentId}:`)) {
      throw new Error(`The Trash recovery item agent does not match its session key: ${key}`);
    }
    if (value.lineageStatus !== "complete") {
      throw new Error(`The Trash recovery item has incomplete transcript lineage: ${key}`);
    }
    if (
      !Array.isArray(value.generationIds) ||
      value.generationIds.length === 0 ||
      value.generationIds.some(
        (generationId) => typeof generationId !== "string" || !generationId.trim(),
      )
    ) {
      throw new Error(`The Trash recovery item has invalid generation identities: ${key}`);
    }
    const generationIds = value.generationIds.map((generationId) => generationId.trim());
    if (
      new Set(generationIds).size !== generationIds.length ||
      !generationIds.includes(sessionId)
    ) {
      throw new Error(
        `The Trash recovery item does not prove its exact session generation: ${key}`,
      );
    }
    for (const generationId of generationIds) {
      const generationOwner = generationOwners.get(generationId);
      if (generationOwner) {
        throw new Error(
          `The Trash recovery generation identity ${generationId} is shared by ${generationOwner} and ${key}`,
        );
      }
      generationOwners.set(generationId, key);
    }
    const parentKey =
      value.parentKey === null
        ? null
        : requiredText(value.parentKey, `The Trash recovery item has an invalid parent: ${key}`);
    const parentRelation =
      value.parentRelation === null
        ? null
        : value.parentRelation === "spawnedBy" || value.parentRelation === "parentSessionKey"
          ? value.parentRelation
          : undefined;
    if (parentRelation === undefined) {
      throw new Error(`The Trash recovery item has an unsupported parent relation: ${key}`);
    }
    if ((parentKey === null) !== (parentRelation === null)) {
      throw new Error(`The Trash recovery item has an incomplete parent identity: ${key}`);
    }
    if (key === rootKey && parentKey !== null) {
      throw new Error(`The Trash recovery root item has a parent: ${rootKey}`);
    }
    if (key !== rootKey && parentKey === null) {
      throw new Error(`The Trash recovery item is detached from its root: ${key}`);
    }
    return Object.freeze({
      key,
      parentKey,
      parentRelation,
      sessionId,
      generationIds: Object.freeze(generationIds),
      agentId,
      projectId: itemProjectId,
    });
  });

  const byKey = new Map(items.map((item) => [item.key, item]));
  if (!byKey.has(rootKey)) throw new Error(`The Trash recovery tree has no exact root: ${rootKey}`);
  const depths = new Map<string, number>();
  const depth = (item: EmptyGenerationRecoveryTreeItem, visiting = new Set<string>()): number => {
    const cached = depths.get(item.key);
    if (cached !== undefined) return cached;
    if (visiting.has(item.key)) {
      throw new Error(`The Trash recovery tree contains a parent cycle: ${item.key}`);
    }
    if (item.key === rootKey) {
      depths.set(item.key, 0);
      return 0;
    }
    const parent = item.parentKey ? byKey.get(item.parentKey) : undefined;
    if (!parent) throw new Error(`The Trash recovery item has a missing parent: ${item.key}`);
    const value = depth(parent, new Set(visiting).add(item.key)) + 1;
    depths.set(item.key, value);
    return value;
  };
  for (const item of items) depth(item);
  return items.toSorted(
    (left, right) => depth(left) - depth(right) || left.key.localeCompare(right.key),
  );
}

type SessionGroupMember = {
  key?: string;
  sessionId?: string;
  agentId?: string;
  parentKey?: string | null;
  parentRelation?: "spawnedBy" | "parentSessionKey" | null;
  childKeys?: string[];
};

async function assertAuthoritativeCurrentAbsence(
  client: GatewayTestClient,
  rootKey: string,
  items: readonly EmptyGenerationRecoveryTreeItem[],
): Promise<void> {
  const group = await client.request<{
    activeKey?: string;
    members?: SessionGroupMember[];
  }>("session_group.get", { key: rootKey });
  if (group.activeKey?.trim() !== rootKey || !Array.isArray(group.members)) {
    throw new Error(`The current Trash recovery group could not be proved: ${rootKey}`);
  }
  const itemKeys = new Set(items.map((item) => item.key));
  const itemsByKey = new Map(items.map((item) => [item.key, item]));
  const memberKeys = new Set<string>();
  for (const member of group.members) {
    const key = requiredText(
      member?.key,
      `The current Trash recovery group has an invalid member.`,
    );
    if (memberKeys.has(key)) {
      throw new Error(`The current Trash recovery group has a duplicate member: ${key}`);
    }
    memberKeys.add(key);
    if (!itemKeys.has(key)) {
      throw new Error(`The current Trash recovery group contains an unowned member: ${key}`);
    }
    const expected = itemsByKey.get(key)!;
    if (Object.hasOwn(member, "agentId")) {
      const agentId = requiredText(
        member.agentId,
        `The current Trash recovery group has invalid agent metadata: ${key}`,
      );
      if (agentId !== expected.agentId) {
        throw new Error(`The current Trash recovery group has mismatched agent metadata: ${key}`);
      }
    }
    const hasParentKey = Object.hasOwn(member, "parentKey");
    const hasParentRelation = Object.hasOwn(member, "parentRelation");
    if (hasParentKey || hasParentRelation) {
      if (
        !hasParentKey ||
        !hasParentRelation ||
        member.parentKey === undefined ||
        member.parentRelation === undefined
      ) {
        throw new Error(`The current Trash recovery group has incomplete parent metadata: ${key}`);
      }
      const parent = normalisedParent(member);
      const expectedParent =
        expected.parentKey && expected.parentRelation
          ? { key: expected.parentKey, relation: expected.parentRelation }
          : null;
      if (
        (parent === null) !== (expectedParent === null) ||
        (parent &&
          expectedParent &&
          (parent.key !== expectedParent.key || parent.relation !== expectedParent.relation))
      ) {
        throw new Error(`The current Trash recovery group has mismatched parent metadata: ${key}`);
      }
    }
    if (typeof member.sessionId === "string" && member.sessionId.trim()) {
      throw new Error(`The Trash recovery session still has a current runtime generation: ${key}`);
    }
  }
  for (const item of items) {
    const indexed = await client.request<{ session?: unknown }>("session_index.get", {
      sessionKey: item.key,
    });
    if (indexed.session !== null) {
      throw new Error(
        `The Trash recovery session still has a current catalogue generation: ${item.key}`,
      );
    }
  }
}

function normalisedParent(member: SessionGroupMember): {
  key: string;
  relation: "spawnedBy" | "parentSessionKey";
} | null {
  const key = typeof member.parentKey === "string" ? member.parentKey.trim() : "";
  if (!key) {
    if (member.parentRelation !== undefined && member.parentRelation !== null) {
      throw new Error(
        `The restored session has a parent relation without a parent key: ${member.key ?? "unknown"}`,
      );
    }
    return null;
  }
  if (member.parentRelation !== "spawnedBy" && member.parentRelation !== "parentSessionKey") {
    throw new Error(
      `The restored session has an invalid parent relation: ${member.key ?? "unknown"}`,
    );
  }
  return { key, relation: member.parentRelation };
}

async function assertCatalogueEmptyCurrentGeneration(
  client: GatewayTestClient,
  rootKey: string,
  item: EmptyGenerationRecoveryTreeItem,
): Promise<void> {
  const group = await client.request<{
    rootKey?: string;
    activeKey?: string;
    members?: SessionGroupMember[];
  }>("session_group.get", { key: rootKey });
  if (
    group.rootKey !== rootKey ||
    group.activeKey !== rootKey ||
    !Array.isArray(group.members) ||
    group.members.length !== 1
  ) {
    throw new Error(`The catalogue-empty recovery group is not the exact root: ${rootKey}`);
  }
  const member = group.members[0]!;
  if (
    member.key !== rootKey ||
    member.sessionId !== item.sessionId ||
    member.agentId !== item.agentId
  ) {
    throw new Error(`The catalogue-empty runtime identity does not match Trash: ${rootKey}`);
  }
  if (
    (member.parentKey !== undefined && member.parentKey !== null) ||
    (member.parentRelation !== undefined && member.parentRelation !== null)
  ) {
    throw new Error(`The catalogue-empty runtime parent does not match Trash: ${rootKey}`);
  }
  if (!Array.isArray(member.childKeys) || member.childKeys.length !== 0) {
    throw new Error(`The catalogue-empty runtime root has linked children: ${rootKey}`);
  }
  const indexed = await client.request<{ session?: unknown }>("session_index.get", {
    sessionKey: rootKey,
  });
  if (!isRecord(indexed.session)) {
    throw new Error(`The catalogue-empty recovery row is missing: ${rootKey}`);
  }
  if (
    indexed.session.sessionKey !== rootKey ||
    indexed.session.agentId !== item.agentId ||
    indexed.session.projectId !== item.projectId ||
    indexed.session.sessionId !== ""
  ) {
    throw new Error(`The catalogue-empty recovery row is not the exact blank identity: ${rootKey}`);
  }
}

async function assertRecoveredTreeOwnership(
  client: GatewayTestClient,
  rootKey: string,
  items: readonly EmptyGenerationRecoveryTreeItem[],
): Promise<void> {
  const group = await client.request<{
    activeKey?: string;
    members?: SessionGroupMember[];
  }>("session_group.get", { key: rootKey });
  if (group.activeKey?.trim() !== rootKey || !Array.isArray(group.members)) {
    throw new Error(`The restored Trash recovery group could not be proved: ${rootKey}`);
  }
  const byKey = new Map<string, SessionGroupMember>();
  for (const member of group.members) {
    const key = requiredText(
      member?.key,
      `The restored Trash recovery group has an invalid member.`,
    );
    if (byKey.has(key)) {
      throw new Error(`The restored Trash recovery group has a duplicate member: ${key}`);
    }
    byKey.set(key, member);
  }
  if (
    !sameKeys(
      items.map((item) => item.key),
      byKey.keys(),
    )
  ) {
    throw new Error(`The restored Trash recovery group does not match its proven tree: ${rootKey}`);
  }
  for (const item of items) {
    const member = byKey.get(item.key);
    if (member?.sessionId?.trim() !== item.sessionId || member.agentId?.trim() !== item.agentId) {
      throw new Error(`The restored runtime identity does not match Trash: ${item.key}`);
    }
    const parent = normalisedParent(member);
    const expectedParent =
      item.parentKey && item.parentRelation
        ? { key: item.parentKey, relation: item.parentRelation }
        : null;
    if (JSON.stringify(parent) !== JSON.stringify(expectedParent)) {
      throw new Error(`The restored runtime parent does not match Trash: ${item.key}`);
    }
    const indexed = await client.request<{
      session?: {
        sessionKey?: string;
        sessionId?: string;
        agentId?: string;
        projectId?: string;
      } | null;
    }>("session_index.get", { sessionKey: item.key });
    if (
      indexed.session?.sessionKey !== item.key ||
      indexed.session.sessionId !== item.sessionId ||
      indexed.session.agentId !== item.agentId ||
      indexed.session.projectId !== item.projectId
    ) {
      throw new Error(`The restored catalogue identity does not match Trash: ${item.key}`);
    }
  }
}

async function restoreEmptyGenerationTree(
  client: GatewayTestClient,
  rootKey: string,
  projectId: string,
  markMutationStarted: () => void,
): Promise<EmptyGenerationRecoveryTreeItem[]> {
  const subtree = await client.request<{ items?: unknown[] }>("trash.subtree", {
    type: CHAT_TRASH_TYPE,
    key: rootKey,
  });
  const items = validateRecoveryTree(
    Array.isArray(subtree.items) ? subtree.items : [],
    rootKey,
    projectId,
  );
  await assertAuthoritativeCurrentAbsence(client, rootKey, items);
  for (const item of items) {
    markMutationStarted();
    const repointed = await client.request<{
      ok?: boolean;
      key?: string;
      sessionId?: string;
      created?: boolean;
      linksVerified?: boolean;
    }>("sessions.repoint", {
      key: item.key,
      sessionId: item.sessionId,
      create: true,
      restoreDeletedArchive: true,
      ...(item.parentKey && item.parentRelation === "spawnedBy"
        ? { spawnedBy: item.parentKey }
        : {}),
      ...(item.parentKey && item.parentRelation === "parentSessionKey"
        ? { parentSessionKey: item.parentKey }
        : {}),
    });
    if (
      repointed.ok !== true ||
      repointed.key !== item.key ||
      repointed.sessionId !== item.sessionId ||
      repointed.created !== true ||
      repointed.linksVerified !== true
    ) {
      throw new Error(`The Trash recovery repoint was not verified: ${item.key}`);
    }
  }
  const restored = await client.request<{
    ok?: boolean;
    restored?: boolean;
    sessionKeys?: string[];
  }>("trash.restore", { type: CHAT_TRASH_TYPE, key: rootKey });
  if (
    restored.ok !== true ||
    restored.restored !== true ||
    new Set(restored.sessionKeys ?? []).size !== (restored.sessionKeys ?? []).length ||
    !sameKeys(
      items.map((item) => item.key),
      restored.sessionKeys ?? [],
    )
  ) {
    throw new Error(`The Trash recovery catalogue restore was not verified: ${rootKey}`);
  }
  await assertRecoveredTreeOwnership(client, rootKey, items);
  return items;
}

async function restoreEmptyCatalogueGenerationTree(
  client: GatewayTestClient,
  rootKey: string,
  projectId: string,
  refusedSessionId: string,
  markMutationStarted: () => void,
): Promise<EmptyGenerationRecoveryTreeItem[]> {
  const subtree = await client.request<{ items?: unknown[] }>("trash.subtree", {
    type: CHAT_TRASH_TYPE,
    key: rootKey,
  });
  const items = validateRecoveryTree(
    Array.isArray(subtree.items) ? subtree.items : [],
    rootKey,
    projectId,
  );
  if (items.length !== 1 || items[0]?.key !== rootKey) {
    throw new Error(`The catalogue-empty recovery tree is not a single exact root: ${rootKey}`);
  }
  const root = items[0]!;
  if (root.sessionId !== refusedSessionId) {
    throw new Error(`The catalogue-empty refusal does not match the frozen generation: ${rootKey}`);
  }
  await assertCatalogueEmptyCurrentGeneration(client, rootKey, root);
  markMutationStarted();
  const repointed = await client.request<{
    ok?: boolean;
    key?: string;
    previousSessionId?: string;
    sessionId?: string;
    created?: boolean;
    linksVerified?: boolean;
  }>("sessions.repoint", {
    key: root.key,
    sessionId: root.sessionId,
    create: true,
    restoreDeletedArchive: true,
  });
  if (
    repointed.ok !== true ||
    repointed.key !== root.key ||
    repointed.previousSessionId !== root.sessionId ||
    repointed.sessionId !== root.sessionId ||
    repointed.created !== false ||
    repointed.linksVerified !== true
  ) {
    throw new Error(`The catalogue-empty recovery repoint was not verified: ${root.key}`);
  }
  const restored = await client.request<{
    ok?: boolean;
    restored?: boolean;
    sessionKeys?: string[];
  }>("trash.restore", { type: CHAT_TRASH_TYPE, key: rootKey });
  if (
    restored.ok !== true ||
    restored.restored !== true ||
    !Array.isArray(restored.sessionKeys) ||
    restored.sessionKeys.length !== 1 ||
    restored.sessionKeys[0] !== rootKey
  ) {
    throw new Error(`The catalogue-empty Trash restore was not verified: ${rootKey}`);
  }
  await assertCatalogueEmptyCurrentGeneration(client, rootKey, root);
  return items;
}

/**
 * Retry only the known empty-current-generation live-test refusal. Every
 * recovery mutation remains project-gated and uses supported runtime RPCs.
 */
export async function permanentlyDeleteTestChatsWithEmptyGenerationRecovery(
  client: GatewayTestClient,
  sessionKeys: Iterable<string>,
  options: EmptyGenerationRecoveryOptions,
): Promise<EmptyGenerationRecoveryResult> {
  const projectId = requiredText(
    options.projectId,
    "A dedicated test project is required for empty-generation recovery.",
  );
  if (typeof options.materialiseWithDeterministicFake !== "function") {
    throw new Error("A deterministic fake materialisation callback is required.");
  }
  const recoveredRootKeys: string[] = [];
  const failures: Error[] = [];
  const uniqueKeys = new Set([...sessionKeys].map((key) => key.trim()).filter(Boolean));
  for (const rootKey of uniqueKeys) {
    try {
      await permanentlyDeleteTestChat(client, rootKey);
      continue;
    } catch (canonicalErrorValue) {
      const canonicalError = errorValue(canonicalErrorValue);
      const refusal = parseEmptyCurrentGenerationRefusal(canonicalErrorValue);
      if (!refusal) {
        failures.push(canonicalError);
        continue;
      }
      let recoveryMutationStarted = false;
      try {
        const markMutationStarted = () => {
          recoveryMutationStarted = true;
        };
        const items =
          refusal.kind === "lineage_absent"
            ? await restoreEmptyGenerationTree(client, rootKey, projectId, markMutationStarted)
            : await restoreEmptyCatalogueGenerationTree(
                client,
                rootKey,
                projectId,
                refusal.sessionId,
                markMutationStarted,
              );
        const root = items.find((item) => item.key === rootKey)!;
        await options.materialiseWithDeterministicFake(
          Object.freeze({
            client,
            rootKey,
            projectId,
            agentId: root.agentId,
            sessionId: root.sessionId,
            items: Object.freeze([...items]),
          }),
        );
        await assertRecoveredTreeOwnership(client, rootKey, items);
        await permanentlyDeleteTestChat(client, rootKey);
        recoveredRootKeys.push(rootKey);
      } catch (recoveryErrorValue) {
        const recoveryErrors = [canonicalError, errorValue(recoveryErrorValue)];
        if (recoveryMutationStarted) {
          try {
            await permanentlyDeleteTestChat(client, rootKey);
          } catch (compensationErrorValue) {
            recoveryErrors.push(errorValue(compensationErrorValue));
          }
        }
        failures.push(
          new AggregateError(
            recoveryErrors,
            `Empty-current-generation recovery failed for test chat: ${rootKey}`,
          ),
        );
      }
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `${failures.length} test chat cleanup operation(s) failed.${describeCleanupFailures(failures)}`,
    );
  }
  return { recoveredRootKeys };
}
