export type RuntimeWebDiagnosticCode = "WEB_SEARCH_PROVIDER_INVALID_AUTODETECT";

export type RuntimeWebDiagnostic = {
  code: RuntimeWebDiagnosticCode;
  message: string;
  path?: string;
};

/**
 * What the runtime snapshot knows about web search. No key: a search provider
 * runs on its provider's connection, read when it searches (plan
 * one-provider-connection, phase 4), so "auto" is decided live
 * (`resolveWebSearchProviderId`), never frozen here.
 */
export type RuntimeWebSearchMetadata = {
  providerConfigured?: string;
  providerSource: "configured" | "auto-detect";
  diagnostics: RuntimeWebDiagnostic[];
};

export type RuntimeWebFetchFirecrawlMetadata = {
  /** Web fetch's Firecrawl step is switched on (it then runs on the Firecrawl connection). */
  active: boolean;
  diagnostics: RuntimeWebDiagnostic[];
};

export type RuntimeWebToolsMetadata = {
  search: RuntimeWebSearchMetadata;
  fetch: {
    firecrawl: RuntimeWebFetchFirecrawlMetadata;
  };
  diagnostics: RuntimeWebDiagnostic[];
};
