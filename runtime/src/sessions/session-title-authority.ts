import { randomUUID } from "node:crypto";
import { loadConfig } from "../config/io.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";

export type SessionTitleSource = "user" | "auto" | "derived" | "system";

export type SessionTitleWriteResult = {
  state: "changed" | "unchanged" | "missing";
  current: {
    title: string | null;
    titleSource: SessionTitleSource | null;
    titleUpdatedAt: string | null;
  } | null;
};

type TitleSessionStore = {
  mutate(
    storePath: string,
    sessionKey: string,
    mutate: (
      existing: { sessionId?: string; updatedAt?: number } | undefined,
    ) => { sessionId: string; updatedAt: number } | undefined,
  ): Promise<unknown>;
  setTitle(
    storePath: string,
    sessionKey: string,
    title: string | null,
    source?: SessionTitleSource,
  ): Promise<SessionTitleWriteResult>;
  reconcileTitle(storePath: string, sessionKey: string): Promise<SessionTitleWriteResult>;
  refreshTitleCache(storePath: string, sessionKey: string): Promise<boolean>;
};

const titleSessionStore = SessionStore as unknown as TitleSessionStore;

function resolveTitleStorePath(sessionKey: string, agentId?: string): string {
  const parsedAgentId = /^agent:([^:]+):/i.exec(sessionKey)?.[1];
  const resolvedAgentId = agentId?.trim() || parsedAgentId || "main";
  return resolveStorePath(loadConfig().session?.store, { agentId: resolvedAgentId });
}

export function setAuthoritativeSessionTitle(params: {
  sessionKey: string;
  agentId?: string;
  title: string | null;
  source?: SessionTitleSource;
}): Promise<SessionTitleWriteResult> {
  return titleSessionStore.setTitle(
    resolveTitleStorePath(params.sessionKey, params.agentId),
    params.sessionKey,
    params.title,
    params.source,
  );
}

/**
 * Seed a title for a pristine UI-created session before its first run. The
 * provisional sessions.db row gives the seed an authority home immediately;
 * the runtime later reuses its stable session id when it creates the transcript.
 */
export async function seedAuthoritativeSessionTitle(params: {
  sessionKey: string;
  agentId?: string;
  title: string;
}): Promise<SessionTitleWriteResult> {
  const storePath = resolveTitleStorePath(params.sessionKey, params.agentId);
  await titleSessionStore.mutate(storePath, params.sessionKey, (existing) =>
    existing
      ? undefined
      : {
          sessionId: randomUUID(),
          updatedAt: Date.now(),
        },
  );

  const reconciled = await titleSessionStore.reconcileTitle(storePath, params.sessionKey);
  if (reconciled.current?.title?.trim()) return reconciled;
  return titleSessionStore.setTitle(
    storePath,
    params.sessionKey,
    params.title,
    "system",
  );
}

export function reconcileAuthoritativeSessionTitle(
  sessionKey: string,
  agentId?: string,
): Promise<SessionTitleWriteResult> {
  return titleSessionStore.reconcileTitle(resolveTitleStorePath(sessionKey, agentId), sessionKey);
}

export function refreshAuthoritativeSessionTitleCache(
  sessionKey: string,
  agentId?: string,
): Promise<boolean> {
  return titleSessionStore.refreshTitleCache(
    resolveTitleStorePath(sessionKey, agentId),
    sessionKey,
  );
}
