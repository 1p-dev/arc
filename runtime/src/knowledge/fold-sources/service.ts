import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { LEGACY_MANUAL_FOLD_ID_PREFIX } from "../../canon/memory-space-ref-legacy.js";
import type { RepositoryFacts } from "../../memory-providers/repository-facts.js";
import type { VaultRef } from "../../vault/types.js";
import type { FoldProject } from "../fold-client.js";
import type { FoldSpacesSpace } from "../fold-spaces/wire.js";
import {
  cleanFoldSourceBackend,
  cleanFoldSpaceId,
  foldSpaceProbeError,
  requireFoldSpaceCredential,
  type FoldSourceBackend,
} from "./fold-space.js";
import { sharedSourceRefusal, type SharedSourceAttempt } from "./shared-source-refusal.js";
import {
  FOLD_PROJECT_UUID_RE,
  FoldSourcesError,
  optionalFoldSourceCredentialRef,
  rejectLegacyFoldSourceCredentialInput,
  type FoldSourceCreateInput,
  type FoldSourceDeleteInput,
  type FoldSourceDeleteResult,
  type FoldSourceMutationResult,
  type FoldSourceProjectSummary,
  type FoldSourcesCallContext,
  type FoldSourcesListInput,
  type FoldSourcesListResult,
  type FoldSourceUpdateInput,
  type ManualFoldSourceItem,
} from "./types.js";

type Awaitable<T> = T | Promise<T>;

export type ManualFoldSourceRecord = {
  id: string;
  displayName: string;
  endpointUrl: string;
  foldProjectId: string;
  slug: string;
  provider?: string;
  rootPath?: string;
  credentialRef?: VaultRef;
  /** Absent for Fold Opensource. */
  backend?: FoldSourceBackend;
  /** A Fold Space's control address. */
  controlUrl?: string;
  /** Set when the source is the index record of a memory connected from a memory
   *  account, live or waiting to be connected again: that space's registry id
   *  and the account (empty when the account is gone). */
  memory?: { space: string; account: string };
  /** The git repository its Fold project indexes, as Fold last listed it; only for a refusal's step. */
  repository?: RepositoryFacts;
  custom: boolean;
  updatedAt: string;
};

export type ManualFoldSourceWrite = Omit<ManualFoldSourceRecord, "custom" | "updatedAt" | "repository">;

export type ManualFoldSourcePageRequest = {
  query: string;
  limit: number;
  offset: number;
  linkedProjectId?: string;
  excludeSourceIds?: readonly string[];
};

export type ManualFoldSourcePageResult = {
  items: ManualFoldSourceRecord[];
  total: number;
  projectIdsBySourceId: ReadonlyMap<string, readonly string[]>;
};

export type FoldSourcesServiceDependencies = {
  resolveProject(value: string): Awaitable<string>;
  listProjects(): Awaitable<FoldSourceProjectSummary[]>;
  listAgentProjectIds(agentId: string): Awaitable<string[]>;
  listManualSources(input: ManualFoldSourcePageRequest): Awaitable<ManualFoldSourcePageResult>;
  getManualSource(id: string): Awaitable<ManualFoldSourceRecord | null>;
  findSourceByIdentity(endpointUrl: string, foldProjectId: string): Awaitable<ManualFoldSourceRecord | null>;
  createOrPromoteManualSource(source: ManualFoldSourceWrite, linkProjectId?: string): Awaitable<void>;
  upsertManualSource(source: ManualFoldSourceWrite): Awaitable<void>;
  setSourceLinkedToProject(sourceId: string, projectId: string, linked: boolean): Awaitable<void>;
  listSourceProjectIds(sourceId: string): Awaitable<string[]>;
  deleteManualSource(id: string): Awaitable<void>;
  listResourceDerivedSourceIds(): Awaitable<ReadonlySet<string>>;
  isResourceDerivedSource(sourceId: string): Awaitable<boolean>;
  hasCredential(sourceId: string): Awaitable<boolean>;
  listCredentialSourceIds(sourceIds: readonly string[]): Awaitable<ReadonlySet<string>>;
  linkCredential(sourceId: string, credentialRef: VaultRef, projectId: string): Awaitable<{ grantCreated: boolean }>;
  unlinkCredential(sourceId: string, credentialRef: VaultRef): Awaitable<void>;
  deleteLegacyCredential(sourceId: string): Awaitable<void>;
  probeFoldProject(input: {
    sourceId: string;
    endpointUrl: string;
    foldProjectId: string;
    credentialRef?: VaultRef;
    projectId: string;
  }): Awaitable<FoldProject>;
  /**
   * The Fold project behind an id or a slug, opened with the credential this
   * instance holds for its OWN endpoints. Null when the endpoint belongs to
   * somebody else: a slug cannot be resolved without opening the server, and
   * there is nothing to open a foreign one with until a credential is captured.
   */
  resolveInstanceFoldProject(input: { endpointUrl: string; projectRef: string }): Awaitable<FoldProject | null>;
  /**
   * The refusal when something already holds the space a plain source would
   * reach (a memory connected from an account, or an account whose key
   * reaches it), naming it and the step to take, or null. A space is connected
   * once (memory-space-providers, section 06). The memory providers own the words.
   */
  refuseSecondWayToSpace(input: {
    backend: FoldSourceBackend;
    foldProjectId: string;
  }): Awaitable<FoldSourcesError | null>;
  /**
   * The refusal when an agent may not send this key to this address, or null:
   * the Vault's agent-key rule (vault/agent-key-destination.ts), the one
   * memory_accounts keeps. Asked only for an agent's call, and only when the
   * key would reach an address this source has not sent it to before.
   */
  agentKeyRefusal(input: {
    agentId: string;
    credentialRef: VaultRef;
    endpointUrl: string;
  }): Awaitable<FoldSourcesError | null>;
  /** A Fold Space's status, read with the source's own token. */
  probeFoldSpace(input: {
    sourceId: string;
    queryUrl: string;
    space: string;
    credentialRef: VaultRef;
    projectId: string;
  }): Awaitable<FoldSpacesSpace>;
  emitUpdated(projectIds: string[], payload: Record<string, unknown>): Awaitable<void>;
};

export type FoldSourcesService = {
  list(input: FoldSourcesListInput, context: FoldSourcesCallContext): Promise<FoldSourcesListResult>;
  create(input: FoldSourceCreateInput, context: FoldSourcesCallContext): Promise<FoldSourceMutationResult>;
  update(input: FoldSourceUpdateInput, context: FoldSourcesCallContext): Promise<FoldSourceMutationResult>;
  delete(input: FoldSourceDeleteInput, context: FoldSourcesCallContext): Promise<FoldSourceDeleteResult>;
};

const DEFAULT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 100;

function cleanName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) {
    throw new FoldSourcesError("display_name_required", "Enter a display name.");
  }
  if (name.length > 120) {
    throw new FoldSourcesError("display_name_too_long", "Use a display name of 120 characters or fewer.");
  }
  return name;
}

export function normaliseFoldEndpoint(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) {
    throw new FoldSourcesError("endpoint_url_required", "Enter the Fold endpoint URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new FoldSourcesError("endpoint_url_invalid", "Enter a valid Fold endpoint URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new FoldSourcesError(
      "endpoint_url_invalid",
      "The endpoint URL cannot contain credentials, a query or a fragment.",
    );
  }
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(loopback && parsed.protocol === "http:")) {
    throw new FoldSourcesError("endpoint_url_insecure", "Use HTTPS for remote Fold endpoints.");
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

/** A Fold project named the way Fold itself names one: by durable id, or by the
 *  slug a person actually has to hand after indexing. */
export type FoldProjectRef = { id: string } | { slug: string };

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,199}$/i;

function cleanProjectRef(value: unknown): FoldProjectRef {
  const raw = typeof value === "string" ? value.trim() : "";
  if (FOLD_PROJECT_UUID_RE.test(raw)) {
    // Fold's ids are lower-case, and the store, the registry and every
    // "connected once" check compare them so: a typed upper-case id is the same project.
    return { id: raw.toLowerCase() };
  }
  if (SLUG_RE.test(raw)) {
    return { slug: raw };
  }
  throw new FoldSourcesError(
    "fold_project_id_invalid",
    "Enter the Fold project ID, or its slug for a Fold endpoint this instance registers.",
  );
}

function cleanSourceId(value: unknown): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id) {
    throw new FoldSourcesError("source_id_required", "Fold Source id is required.");
  }
  return id;
}

function sameCredentialRef(left: VaultRef | undefined, right: VaultRef | undefined): boolean {
  return left?.source === right?.source && left?.provider === right?.provider && left?.id === right?.id;
}

function mutationCredentialRef(input: object): VaultRef | undefined {
  const raw = input as Record<string, unknown>;
  rejectLegacyFoldSourceCredentialInput(raw);
  return optionalFoldSourceCredentialRef(raw.credentialRef);
}

function cleanQuery(value: unknown): string {
  const query = typeof value === "string" ? value.trim() : "";
  if (query.length > 200) {
    throw new FoldSourcesError("query_too_long", "Use a search of 200 characters or fewer.");
  }
  return query;
}

function encodeCursor(offset: number, signature: string): string {
  return Buffer.from(JSON.stringify({ offset, signature })).toString("base64url");
}

function decodeCursor(cursor: string | undefined, signature: string): number {
  if (!cursor) {
    return 0;
  }
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      offset?: unknown;
      signature?: unknown;
    };
    if (decoded.signature !== signature || !Number.isInteger(decoded.offset) || (decoded.offset as number) < 0) {
      throw new Error("invalid");
    }
    return decoded.offset as number;
  } catch {
    throw new FoldSourcesError("invalid_cursor", "This Fold Source page has expired. Reload the list.");
  }
}

export function createFoldSourcesService(deps: FoldSourcesServiceDependencies): FoldSourcesService {
  async function openFoldProject(input: {
    sourceId: string;
    endpointUrl: string;
    foldProjectId: string;
    credentialRef?: VaultRef;
    projectId: string;
  }): Promise<FoldProject> {
    let foldProject: FoldProject;
    try {
      foldProject = await deps.probeFoldProject(input);
    } catch {
      throw new FoldSourcesError(
        "fold_project_unavailable",
        "Player One could not open that Fold project. Check the endpoint, project ID and API key.",
      );
    }
    if (foldProject.id !== input.foldProjectId) {
      throw new FoldSourcesError("fold_project_mismatch", "Fold returned a different project ID.");
    }
    return foldProject;
  }

  /** Opens the source on the service its backend names, which proves the
   *  address, the id and the token together before anything is saved. */
  async function openSource(input: {
    backend: FoldSourceBackend;
    sourceId: string;
    endpointUrl: string;
    foldProjectId: string;
    credentialRef?: VaultRef;
    projectId: string;
  }): Promise<{ slug: string; provider?: string; rootPath?: string }> {
    if (input.backend === "fold-spaces") {
      let space: FoldSpacesSpace;
      try {
        space = await deps.probeFoldSpace({
          sourceId: input.sourceId,
          queryUrl: input.endpointUrl,
          space: input.foldProjectId,
          credentialRef: requireFoldSpaceCredential(input.credentialRef),
          projectId: input.projectId,
        });
      } catch (error) {
        throw foldSpaceProbeError(error);
      }
      if (space.id !== input.foldProjectId) {
        throw new FoldSourcesError("fold_project_mismatch", "Fold returned a different space.");
      }
      // The space id is the slug, so an agent reads it as `fold:<space id>`.
      return { slug: space.id };
    }
    const { backend: _backend, ...fold } = input;
    const foldProject = await openFoldProject(fold);
    return { slug: foldProject.slug, provider: foldProject.provider, rootPath: foldProject.root_path };
  }

  function spaceFields(backend: FoldSourceBackend, controlUrl: string | undefined) {
    return backend === "fold-spaces" ? { backend, ...(controlUrl ? { controlUrl } : {}) } : {};
  }

  function cleanControlUrl(backend: FoldSourceBackend, value: string | undefined): string | undefined {
    return backend === "fold-spaces" && value ? normaliseFoldEndpoint(value) : undefined;
  }

  /**
   * A slug is resolved to the durable id before anything is written: the
   * identity lookup, the credential grant and the stored row all key on the
   * UUID, and a slug can be renamed out from under them.
   */
  async function resolveProjectRef(endpointUrl: string, ref: FoldProjectRef): Promise<string> {
    if ("id" in ref) {
      return ref.id;
    }
    let foldProject: FoldProject | null;
    try {
      foldProject = await deps.resolveInstanceFoldProject({ endpointUrl, projectRef: ref.slug });
    } catch {
      throw new FoldSourcesError(
        "fold_project_unavailable",
        "Player One could not open that Fold project. Check the endpoint, project ID and API key.",
      );
    }
    if (!foldProject) {
      throw new FoldSourcesError(
        "fold_project_slug_unsupported",
        "A slug names a project on a Fold endpoint this instance registers. For another Fold server, enter the project ID.",
      );
    }
    if (foldProject.slug.toLowerCase() !== ref.slug.toLowerCase()) {
      throw new FoldSourcesError("fold_project_mismatch", "Fold returned a different project.");
    }
    return foldProject.id;
  }

  async function resolveProject(
    requested: string | undefined,
    context: FoldSourcesCallContext,
  ): Promise<FoldSourceProjectSummary> {
    const value = requested?.trim() || context.currentProjectId?.trim();
    if (!value) {
      throw new FoldSourcesError("project_required", "A project is required.");
    }
    let id: string;
    try {
      id = await deps.resolveProject(value);
    } catch {
      throw new FoldSourcesError("project_not_found", "The project was not found.");
    }
    const project = (await deps.listProjects()).find((candidate) => candidate.id === id);
    if (!project) {
      throw new FoldSourcesError("project_not_found", "The project was not found.");
    }
    if (context.requireProjectAccess) {
      const caller = context.callerAgentId?.trim();
      if (!caller || !(await deps.listAgentProjectIds(caller)).includes(id)) {
        throw new FoldSourcesError("project_access_denied", "This agent is not part of the project.");
      }
    }
    return project;
  }

  async function requireSourceAccess(
    source: ManualFoldSourceRecord,
    context: FoldSourcesCallContext,
    attempted: SharedSourceAttempt,
  ): Promise<string[]> {
    const projectIds = await deps.listSourceProjectIds(source.id);
    if (!context.requireProjectAccess) {
      return projectIds;
    }
    const caller = context.callerAgentId?.trim();
    const allowed = caller ? new Set(await deps.listAgentProjectIds(caller)) : new Set<string>();
    if (projectIds.some((projectId) => !allowed.has(projectId))) {
      throw sharedSourceRefusal(source, attempted);
    }
    return projectIds;
  }

  async function toItem(source: ManualFoldSourceRecord, projectId: string): Promise<ManualFoldSourceItem> {
    const projectIds = await deps.listSourceProjectIds(source.id);
    return {
      id: source.id,
      displayName: source.displayName,
      backend: source.backend ?? "fold",
      endpointUrl: source.endpointUrl,
      foldProjectId: source.foldProjectId,
      ...(source.controlUrl ? { controlUrl: source.controlUrl } : {}),
      hasApiKey: Boolean(source.credentialRef) || (await deps.hasCredential(source.id)),
      linkedToProject: projectIds.includes(projectId),
      linkedProjectCount: projectIds.length,
      updatedAt: source.updatedAt,
    };
  }

  /** A Memory Space's or Workspace's own index is changed through that resource.
   *  A connected memory's index record, live or waiting to be connected again,
   *  is the memory accounts' own to change, and only for the record that call
   *  names (`memoryIndexRecord`). */
  async function requireStandaloneSource(
    source: ManualFoldSourceRecord,
    context?: FoldSourcesCallContext,
  ): Promise<void> {
    if (source.memory && context?.connectingMemoryOf && context.memoryIndexRecord === source.id) {
      return;
    }
    if (await deps.isResourceDerivedSource(source.id)) {
      throw new FoldSourcesError(
        "resource_source_derived",
        "This Fold project belongs to a Memory Space or Workspace. Manage it through that resource instead.",
      );
    }
  }

  /**
   * A connect from a memory account takes no source over: the only one it may
   * write again is its memory's own index record, and only while no project
   * links it as a source of its own. Anything else at the space (a plain
   * source somebody added, the instance's own catalogue row, a record that
   * gained project links while it waited) refuses the connect with what it is
   * and the step that clears it.
   */
  async function requireNotTakenOver(existing: ManualFoldSourceRecord, context: FoldSourcesCallContext): Promise<void> {
    const ownRecord = existing.id === context.memoryIndexRecord;
    if (ownRecord && (await deps.listSourceProjectIds(existing.id)).length === 0) {
      return;
    }
    const step = existing.custom
      ? `remove it first, from its projects' Fold sources or with fold_sources action=delete id=${existing.id} confirm=${existing.id}, then connect the space again`
      : "it is this instance's own Fold project, which stays: link it to the projects that need it with context_connections instead";
    throw new FoldSourcesError(
      "memory_space_already_connected",
      `That space is already reached here by the Fold source ${existing.displayName} (${existing.id})${ownRecord ? ", which projects now search as a source of their own" : ""}, so the connect took nothing over and changed nothing. A space is connected once: ${step}.`,
      { sourceId: existing.id },
    );
  }

  /** A plain source is never a second way to a space a memory account holds. */
  async function requireSpaceNotHeld(
    backend: FoldSourceBackend,
    foldProjectId: string,
    context: FoldSourcesCallContext,
  ): Promise<void> {
    if (context.connectingMemoryOf) {
      return;
    }
    const refusal = await deps.refuseSecondWayToSpace({ backend, foldProjectId });
    if (refusal) {
      throw refusal;
    }
  }

  /** A memory connected from a memory account is changed where it was
   *  connected (the Accounts and Memories pages), not by an agent's Fold
   *  Sources call: its key is the account's, and an every-project memory has
   *  no project link for the agent check below to hold it to. */
  function requireNotAccountMemory(source: ManualFoldSourceRecord, context: FoldSourcesCallContext): void {
    if (source.memory && context.requireProjectAccess) {
      throw new FoldSourcesError(
        "source_is_account_memory",
        "This Fold Source is a memory connected from a memory account. The operator changes it on the Memories page.",
      );
    }
  }

  /**
   * An agent never sends a key to an address it did not already go to, unless
   * the operator just typed it for this in a form card. A source sends its key
   * to its endpoint (the query address); a Fold Space's control address is
   * stored but is sent the account's key, never the source's. A key already
   * going to the endpoint (this source's own, or another source's or account's
   * there) adds nothing, so legitimate sources work as before. The pages are
   * the operator's own and are not asked.
   */
  async function requireAgentMayUseKey(
    context: FoldSourcesCallContext,
    input: {
      credentialRef: VaultRef | undefined;
      endpointUrl: string;
      /** The key and endpoint the stored source already has, when it exists. */
      current?: { credentialRef?: VaultRef; endpointUrl: string; holdsLegacyKey: () => Awaitable<boolean> };
    },
  ): Promise<void> {
    const agentId = context.callerAgentId?.trim();
    if (!agentId) {
      return;
    }
    const { credentialRef, endpointUrl, current } = input;
    const moved = current !== undefined && current.endpointUrl !== endpointUrl;
    if (!credentialRef) {
      // An old source's key is kept by its source id and was exposed before the Vault
      // kept it, so it never goes anywhere new.
      if (moved && (await current.holdsLegacyKey())) {
        throw new FoldSourcesError(
          "key_not_for_this_address",
          `Refused: this source's key goes only to ${current.endpointUrl}, and moving the source sends it to ${endpointUrl}. Ask the operator for the key for the new address with a secret field in a form card, and update with endpoint_url and the credential_ref it gives within half an hour, or let them change it in Project Knowledge. Nothing was changed.`,
        );
      }
      return;
    }
    if (!moved && current && sameCredentialRef(credentialRef, current.credentialRef)) {
      return;
    }
    const refusal = await deps.agentKeyRefusal({ agentId, credentialRef, endpointUrl });
    if (refusal) {
      throw refusal;
    }
  }

  async function requireCustomStandaloneSource(
    source: ManualFoldSourceRecord,
    context?: FoldSourcesCallContext,
  ): Promise<void> {
    await requireStandaloneSource(source, context);
    if (!source.custom) {
      throw new FoldSourcesError(
        "source_not_custom",
        "This Fold project is a discovered catalogue source and cannot be managed here.",
      );
    }
  }

  function toListItem(
    source: ManualFoldSourceRecord,
    projectId: string,
    projectIds: readonly string[],
    credentialSourceIds: ReadonlySet<string>,
  ): ManualFoldSourceItem {
    return {
      id: source.id,
      displayName: source.displayName,
      backend: source.backend ?? "fold",
      endpointUrl: source.endpointUrl,
      foldProjectId: source.foldProjectId,
      ...(source.controlUrl ? { controlUrl: source.controlUrl } : {}),
      hasApiKey: credentialSourceIds.has(source.id), // secret-scan-ok: boolean metadata only
      linkedToProject: projectIds.includes(projectId),
      linkedProjectCount: projectIds.length,
      updatedAt: source.updatedAt,
    };
  }

  async function list(input: FoldSourcesListInput, context: FoldSourcesCallContext): Promise<FoldSourcesListResult> {
    const project = await resolveProject(input.project, context);
    const requestedLimit = Number(input.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(Math.trunc(requestedLimit), 1), MAX_PAGE_SIZE)
      : DEFAULT_PAGE_SIZE;
    const query = cleanQuery(input.query);
    const signature = JSON.stringify({
      projectId: project.id,
      query: query.toLowerCase(),
      limit,
      projectOnly: Boolean(context.requireProjectAccess),
    });
    const offset = decodeCursor(input.cursor, signature);
    const resourceDerivedSourceIds = await deps.listResourceDerivedSourceIds();
    const page = await deps.listManualSources({
      query,
      limit,
      offset,
      ...(context.requireProjectAccess ? { linkedProjectId: project.id } : {}),
      excludeSourceIds: [...resourceDerivedSourceIds],
    });
    const nativeCredentialSourceIds = page.items.filter((source) => source.credentialRef).map((source) => source.id);
    const legacyCredentialSourceIds = await deps.listCredentialSourceIds(
      page.items.filter((source) => !source.credentialRef).map((source) => source.id),
    );
    const credentialSourceIds = new Set([...nativeCredentialSourceIds, ...legacyCredentialSourceIds]);
    return {
      project,
      items: page.items.map((source) =>
        toListItem(source, project.id, page.projectIdsBySourceId.get(source.id) ?? [], credentialSourceIds),
      ),
      total: page.total,
      nextCursor: offset + page.items.length < page.total ? encodeCursor(offset + page.items.length, signature) : null,
    };
  }

  async function create(
    input: FoldSourceCreateInput,
    context: FoldSourcesCallContext,
  ): Promise<FoldSourceMutationResult> {
    const project = await resolveProject(input.project, context);
    const displayName = cleanName(input.displayName);
    const backend = cleanFoldSourceBackend(input.backend);
    const endpointUrl = normaliseFoldEndpoint(input.endpointUrl);
    const foldProjectId =
      backend === "fold-spaces"
        ? cleanFoldSpaceId(input.foldProjectId)
        : await resolveProjectRef(endpointUrl, cleanProjectRef(input.foldProjectId));
    const controlUrl = cleanControlUrl(backend, input.controlUrl);
    const incomingCredentialRef = mutationCredentialRef(input);
    await requireSpaceNotHeld(backend, foldProjectId, context);
    const existing = await deps.findSourceByIdentity(endpointUrl, foldProjectId);
    if (existing && context.connectingMemoryOf) {
      // Asked again here, by the id the provider gives the space, before anything is written.
      await requireNotTakenOver(existing, context);
    }
    const id = existing?.id ?? `${LEGACY_MANUAL_FOLD_ID_PREFIX}${randomUUID()}`;
    if (existing && (existing.backend ?? "fold") !== backend) {
      throw new FoldSourcesError(
        "source_already_exists",
        "That address and id are already connected as the other kind of Fold Source.",
      );
    }
    if (existing) {
      // An explicit create is the operation which turns a discovered catalogue
      // identity into a custom source. Resource-owned identities stay locked.
      requireNotAccountMemory(existing, context);
      await requireStandaloneSource(existing, context);
      await requireSourceAccess(existing, context, "change");
    }
    const previousCredentialRef = existing?.credentialRef;
    const credentialRef = incomingCredentialRef ?? previousCredentialRef;
    if (backend === "fold-spaces") {
      requireFoldSpaceCredential(credentialRef);
    }
    // An existing identity is the same address, so its own key adds nothing.
    await requireAgentMayUseKey(context, {
      credentialRef,
      endpointUrl,
      ...(existing
        ? {
            current: {
              credentialRef: existing.credentialRef,
              endpointUrl,
              holdsLegacyKey: () => deps.hasCredential(existing.id),
            },
          }
        : {}),
    });
    let grantCreated = false;
    let source: ManualFoldSourceRecord | null = null;
    try {
      if (incomingCredentialRef) {
        ({ grantCreated } = await deps.linkCredential(id, incomingCredentialRef, project.id));
      }
      const opened = await openSource({
        backend,
        sourceId: id,
        endpointUrl,
        foldProjectId,
        credentialRef,
        projectId: project.id,
      });
      await deps.createOrPromoteManualSource(
        {
          id,
          displayName,
          endpointUrl,
          foldProjectId,
          slug: opened.slug,
          provider: opened.provider,
          rootPath: opened.rootPath,
          credentialRef,
          ...spaceFields(backend, controlUrl),
        },
        input.linkToProject === false ? undefined : project.id,
      );
      source = await deps.getManualSource(id);
      if (!source) {
        throw new FoldSourcesError("source_write_failed", "The Fold Source was not saved.");
      }
    } catch (error) {
      if (incomingCredentialRef && grantCreated) {
        await deps.unlinkCredential(id, incomingCredentialRef);
      }
      throw error;
    }
    if (incomingCredentialRef && !sameCredentialRef(incomingCredentialRef, previousCredentialRef)) {
      if (previousCredentialRef) {
        await deps.unlinkCredential(id, previousCredentialRef);
      } else if (existing) {
        await deps.deleteLegacyCredential(id);
      }
    }
    const projectIds = await deps.listSourceProjectIds(id);
    await deps.emitUpdated(projectIds.length > 0 ? projectIds : [project.id], {
      action: existing ? "update" : "create",
      sourceId: id,
    });
    return { ok: true, source: await toItem(source, project.id) };
  }

  async function update(
    input: FoldSourceUpdateInput,
    context: FoldSourcesCallContext,
  ): Promise<FoldSourceMutationResult> {
    const project = await resolveProject(input.project, context);
    const id = cleanSourceId(input.id);
    const current = await deps.getManualSource(id);
    if (!current) {
      throw new FoldSourcesError("source_not_found", "The Fold Source was not found.");
    }
    requireNotAccountMemory(current, context);
    await requireCustomStandaloneSource(current, context);
    await requireSourceAccess(current, context, "change");
    const backend = current.backend ?? "fold";
    if (input.backend !== undefined && cleanFoldSourceBackend(input.backend) !== backend) {
      throw new FoldSourcesError(
        "backend_change_unsupported",
        "A Fold Source keeps its backend. Delete it and connect the other kind instead.",
      );
    }
    const displayName = input.displayName === undefined ? current.displayName : cleanName(input.displayName);
    const endpointUrl =
      input.endpointUrl === undefined ? current.endpointUrl : normaliseFoldEndpoint(input.endpointUrl);
    const foldProjectId =
      input.foldProjectId === undefined
        ? current.foldProjectId
        : backend === "fold-spaces"
          ? cleanFoldSpaceId(input.foldProjectId)
          : await resolveProjectRef(endpointUrl, cleanProjectRef(input.foldProjectId));
    const controlUrl = input.controlUrl === undefined ? current.controlUrl : cleanControlUrl(backend, input.controlUrl);
    const identityChanged = endpointUrl !== current.endpointUrl || foldProjectId !== current.foldProjectId;
    const incomingCredentialRef = mutationCredentialRef(input);
    const credentialRef = incomingCredentialRef ?? current.credentialRef;
    let opened: { slug: string; provider?: string; rootPath?: string } | undefined;
    if (identityChanged) {
      await requireSpaceNotHeld(backend, foldProjectId, context);
      const collision = await deps.findSourceByIdentity(endpointUrl, foldProjectId);
      if (collision && collision.id !== id) {
        await requireCustomStandaloneSource(collision);
        throw new FoldSourcesError("source_already_exists", "That Fold project is already connected.");
      }
    }
    await requireAgentMayUseKey(context, {
      credentialRef,
      endpointUrl,
      current: {
        credentialRef: current.credentialRef,
        endpointUrl: current.endpointUrl,
        holdsLegacyKey: () => deps.hasCredential(id),
      },
    });
    let grantCreated = false;
    try {
      if (incomingCredentialRef) {
        ({ grantCreated } = await deps.linkCredential(id, incomingCredentialRef, project.id));
      }
      if (identityChanged || incomingCredentialRef) {
        opened = await openSource({
          backend,
          sourceId: id,
          endpointUrl,
          foldProjectId,
          credentialRef,
          projectId: project.id,
        });
      }
      await deps.upsertManualSource({
        id,
        displayName,
        endpointUrl,
        foldProjectId,
        slug: opened?.slug ?? current.slug,
        provider: opened?.provider ?? current.provider,
        rootPath: opened?.rootPath ?? current.rootPath,
        credentialRef,
        ...spaceFields(backend, controlUrl),
      });
      if (input.linkToProject !== undefined) {
        await deps.setSourceLinkedToProject(id, project.id, input.linkToProject);
      }
    } catch (error) {
      if (incomingCredentialRef && grantCreated) {
        await deps.unlinkCredential(id, incomingCredentialRef);
      }
      throw error;
    }
    if (incomingCredentialRef && !sameCredentialRef(incomingCredentialRef, current.credentialRef)) {
      if (current.credentialRef) {
        await deps.unlinkCredential(id, current.credentialRef);
      } else {
        await deps.deleteLegacyCredential(id);
      }
    }
    const updated = await deps.getManualSource(id);
    if (!updated) {
      throw new FoldSourcesError("source_write_failed", "The Fold Source was not saved.");
    }
    const projectIds = await deps.listSourceProjectIds(id);
    await deps.emitUpdated([...new Set([...projectIds, project.id])], { action: "update", sourceId: id });
    return { ok: true, source: await toItem(updated, project.id) };
  }

  async function deleteSource(
    input: FoldSourceDeleteInput,
    context: FoldSourcesCallContext,
  ): Promise<FoldSourceDeleteResult> {
    await resolveProject(input.project, context);
    const id = cleanSourceId(input.id);
    const source = await deps.getManualSource(id);
    if (!source) {
      throw new FoldSourcesError("source_not_found", "The Fold Source was not found.");
    }
    requireNotAccountMemory(source, context);
    await requireCustomStandaloneSource(source, context);
    const projectIds = await requireSourceAccess(source, context, "remove");
    if (input.confirm !== id) {
      throw new FoldSourcesError("delete_confirmation_required", "Confirm deletion with the exact Fold Source id.");
    }
    for (const projectId of projectIds) {
      await deps.setSourceLinkedToProject(id, projectId, false);
    }
    try {
      await deps.deleteManualSource(id);
    } catch (error) {
      await Promise.allSettled(projectIds.map((projectId) => deps.setSourceLinkedToProject(id, projectId, true)));
      throw error;
    }
    if (source.credentialRef) {
      await deps.unlinkCredential(id, source.credentialRef);
    } else {
      await deps.deleteLegacyCredential(id);
    }
    await deps.emitUpdated(projectIds, { action: "delete", sourceId: id });
    return { ok: true, id };
  }

  return { list, create, update, delete: deleteSource };
}
