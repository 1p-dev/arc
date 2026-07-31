export const GOOGLE_WORKSPACE_API_TARGETS = {
  calendar: { label: "Google Calendar", host: "www.googleapis.com", pathPrefix: "/calendar/v3/" },
  docs: { label: "Google Docs", host: "docs.googleapis.com", pathPrefix: "/v1/" },
  drive: { label: "Google Drive", host: "www.googleapis.com", pathPrefix: "/drive/v3/" },
  gmail: { label: "Gmail", host: "gmail.googleapis.com", pathPrefix: "/gmail/v1/" },
  sheets: { label: "Google Sheets", host: "sheets.googleapis.com", pathPrefix: "/v4/" },
  slides: { label: "Google Slides", host: "slides.googleapis.com", pathPrefix: "/v1/" },
  tasks: { label: "Google Tasks", host: "tasks.googleapis.com", pathPrefix: "/tasks/v1/" },
} as const;

export type GoogleWorkspaceApiCapability = keyof typeof GOOGLE_WORKSPACE_API_TARGETS;

/**
 * Public, credential-free discovery documents the gws CLI compiles its
 * commands from before it can call any credentialed service API. Served by
 * the proxy's read-only public lane; no token is ever injected or forwarded.
 * Both the legacy central host and the canonical discovery host are listed
 * because CLI versions differ in which one they fetch.
 */
export const GOOGLE_WORKSPACE_DISCOVERY_TARGETS = [
  { host: "www.googleapis.com", port: 443, methods: ["GET", "HEAD"], pathPrefixes: ["/discovery/v1/"] },
  {
    host: "discovery.googleapis.com",
    port: 443,
    methods: ["GET", "HEAD"],
    pathPrefixes: ["/discovery/v1/"],
  },
];
