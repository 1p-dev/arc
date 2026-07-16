export type FoldSourceProjectSummary = {
  id: string;
  name: string;
};

export type ManualFoldSourceItem = {
  id: string;
  displayName: string;
  endpointUrl: string;
  foldProjectId: string;
  hasApiKey: boolean;
  linkedToProject: boolean;
  linkedProjectCount: number;
  updatedAt: string;
};

export type FoldSourcesListInput = {
  project?: string;
  query?: string;
  cursor?: string;
  limit?: number;
};

export type FoldSourcesListResult = {
  project: FoldSourceProjectSummary;
  items: ManualFoldSourceItem[];
  total: number;
  nextCursor: string | null;
};

export type FoldSourceCreateInput = {
  project?: string;
  displayName: string;
  endpointUrl: string;
  foldProjectId: string;
  apiKey?: string;
  linkToProject?: boolean;
};

export type FoldSourceUpdateInput = {
  project?: string;
  id: string;
  displayName?: string;
  endpointUrl?: string;
  foldProjectId?: string;
  apiKey?: string;
  linkToProject?: boolean;
};

export type FoldSourceDeleteInput = {
  project?: string;
  id: string;
  confirm?: string;
};

export type FoldSourceMutationResult = {
  ok: true;
  source: ManualFoldSourceItem;
};

export type FoldSourceDeleteResult = {
  ok: true;
  id: string;
};

export type FoldSourcesCallContext = {
  actor: string;
  currentProjectId?: string;
  callerAgentId?: string;
  requireProjectAccess?: boolean;
};

export class FoldSourcesError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "FoldSourcesError";
    this.code = code;
    this.details = details;
  }
}
