/**
 * Drive and Gmail each carry two prefixes because Google serves media on a
 * separate path: the ordinary API lives under `/drive/v3/` and `/gmail/v1/`,
 * while uploads and media downloads go to `/upload/...`. The broker matches
 * prefixes positionally, so granting only the ordinary prefix blocks every
 * binary transfer through the connection.
 */
export const GOOGLE_WORKSPACE_API_TARGETS = {
  // The Admin SDK APIs share admin.googleapis.com, each under its own
  // /admin/<api>/v1/ path, so each capability admits only its own API.
  admin: {
    label: "Workspace admin (optional, admin accounts only)",
    host: "admin.googleapis.com",
    pathPrefixes: ["/admin/directory/v1/"],
  },
  "admin-reports": {
    label: "Workspace admin reports",
    host: "admin.googleapis.com",
    pathPrefixes: ["/admin/reports/v1/"],
  },
  "admin-datatransfer": {
    label: "Workspace admin data transfers",
    host: "admin.googleapis.com",
    pathPrefixes: ["/admin/datatransfer/v1/"],
  },
  calendar: { label: "Google Calendar", host: "www.googleapis.com", pathPrefixes: ["/calendar/v3/"] },
  docs: { label: "Google Docs", host: "docs.googleapis.com", pathPrefixes: ["/v1/"] },
  drive: {
    label: "Google Drive",
    host: "www.googleapis.com",
    pathPrefixes: ["/drive/v3/", "/upload/drive/v3/"],
  },
  gmail: {
    label: "Gmail",
    host: "gmail.googleapis.com",
    // Same split as Drive: a message with an attachment over about 5MB is sent
    // to /upload/gmail/v1/..., which /gmail/v1/ does not cover.
    pathPrefixes: ["/gmail/v1/", "/upload/gmail/v1/"],
  },
  sheets: { label: "Google Sheets", host: "sheets.googleapis.com", pathPrefixes: ["/v4/"] },
  slides: { label: "Google Slides", host: "slides.googleapis.com", pathPrefixes: ["/v1/"] },
  tasks: { label: "Google Tasks", host: "tasks.googleapis.com", pathPrefixes: ["/tasks/v1/"] },
  youtube: { label: "YouTube", host: "youtube.googleapis.com", pathPrefixes: ["/youtube/v3/"] },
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
