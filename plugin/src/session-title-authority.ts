import { loadConfig, resolveStorePath, SessionStore } from "openclaw/plugin-sdk/config-runtime";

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
