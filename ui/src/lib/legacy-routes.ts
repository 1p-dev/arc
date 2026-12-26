/**
 * Every page that moved into the Admin menu keeps its old URL working, forever.
 *
 * These paths are referenced from the platform skills that runtime agents read,
 * from links agents have already written into live chat transcripts, and from
 * users' bookmarks. A redirect here is not a transitional courtesy.
 *
 * Sub-paths are preserved, so `/manage/vault/requests` lands on
 * `/admin/vault/requests` rather than on the Vault default tab. A redirect that
 * drops the tab is a broken link with extra steps.
 */
export const LEGACY_ROUTE_MAP: ReadonlyArray<readonly [from: string, to: string]> = [
  // Admin paths that were themselves renamed once the pages were named for
  // what they hold: Maintenance became Runtime, Site became Branding.
  ["/admin/maintenance", "/admin/gateway"],
  ["/admin/site", "/admin/branding"],
  // Providers became Accounts (operator, 2026-11-14): the page holds the
  // accounts, each connected to a provider. The old address is in shipped
  // skills, agent tool answers and links already written into chats. The
  // query (`?account=`) and hash ride along.
  ["/admin/providers", "/admin/accounts"],
  // LLM Endpoints moved into Harnesses as its second tab (P3-2, unified routing & pools).
  ["/admin/endpoints", "/admin/harnesses?tab=endpoints"],
  // Routing & Models consolidation (P5-1, unified routing & pools): every former model/kind
  // route and Profiles route redirects directly to its exact tab under /admin/routing.
  // Specific sub-paths come before their parent prefix so deep links never double-hop.
  ["/admin/models/effort", "/admin/routing/effort"],
  ["/admin/models/routing", "/admin/routing?section=rules"],
  ["/admin/models/simulate", "/admin/routing?section=simulate"],
  ["/admin/models/web-search", "/admin/routing/other/web-search"],
  ["/admin/models", "/admin/routing"],
  ["/admin/images/vision", "/admin/routing/other/vision"],
  ["/admin/images", "/admin/routing/other/images"],
  ["/admin/embedding-models", "/admin/routing/other/embeddings"],
  ["/admin/memory-models", "/admin/routing/other/embeddings"],
  ["/admin/voice/transcription", "/admin/voice/services?open=text"],
  ["/admin/voice/calls", "/admin/voice/services?open=allowed"],
  ["/admin/voice/health", "/admin/voice/services?open=checks"],
  // `/admin/voice` itself is a page again (`pages/admin/AdminVoice.tsx`), so only its old tabs redirect.
  // Voice left Routing & Models for that page; each old tab opens what it held.
  ["/admin/routing/other/voice/transcription", "/admin/voice/services?open=text"],
  ["/admin/routing/other/voice/calls", "/admin/voice/services?open=allowed"],
  ["/admin/routing/other/voice/health", "/admin/voice/services?open=checks"],
  ["/admin/routing/other/voice", "/admin/voice/services"],
  ["/admin/decision-models", "/admin/routing/other/decisions"],
  ["/admin/judgement-models", "/admin/routing/other/decisions"],
  ["/admin/harnesses/profiles", "/admin/routing/profiles"],
  // The Backups Import tab folded into Restore (2026-09-30): a selective
  // backup dropped on Restore goes to the same merge review, now called Import
  // chosen items. Both of the tab's old slugs are in shipped skills and in
  // links agents have already written, so they land on Restore.
  ["/admin/backups/imports", "/admin/backups/restore"],
  ["/admin/backups/import", "/admin/backups/restore"],
  // The audit log became the Log tab (operator, 2026-10-01); the backup_status
  // tool and shipped skills linked its old section path.
  ["/admin/backups/audit", "/admin/backups/log"],
  // Settings tabs.
  ["/settings/development-testing", "/admin/development-testing"],
  ["/settings/appearance", "/admin/branding"],
  ["/settings/providers", "/admin/accounts"],
  ["/settings/gateway", "/admin/gateway"],
  ["/settings/images/vision", "/admin/routing/other/vision"],
  ["/settings/images", "/admin/routing/other/images"],
  ["/settings/models/effort", "/admin/routing/effort"],
  ["/settings/models/routing", "/admin/routing?section=rules"],
  ["/settings/models/simulate", "/admin/routing?section=simulate"],
  ["/settings/models/web-search", "/admin/routing/other/web-search"],
  ["/settings/models", "/admin/routing"],
  ["/settings/search", "/admin/search"],
  ["/settings/voice/transcription", "/admin/voice/services?open=text"],
  ["/settings/voice/calls", "/admin/voice/services?open=allowed"],
  ["/settings/voice/health", "/admin/voice/services?open=checks"],
  ["/settings/voice", "/admin/voice/services"],
  ["/settings/vault", "/admin/vault"],
  ["/settings/fold", "/admin/fold"],
  ["/settings/site", "/admin/branding"],
  ["/settings", "/admin/branding"],
  // Pages that lived under Manage > System or Manage > Advanced.
  ["/manage/messaging", "/admin/connections"],
  // Messaging folded into Connections (2026-11-09): every messaging app is a row on the one page
  // that connects everything. Its old address is in shipped skills and links agents have written.
  ["/admin/channels", "/admin/connections"],
  ["/manage/endpoints", "/admin/harnesses?tab=endpoints"],
  ["/manage/webhooks", "/admin/webhooks"],
  ["/manage/observe", "/admin/observe"],
  ["/manage/engram", "/admin/engram"],
  ["/manage/system", "/admin/resources"],
  ["/manage/alerts", "/admin/alerts"],
  ["/manage/vault", "/admin/vault"],
  ["/manage/fold", "/admin/fold"],
  // Top-level pages that moved.
  ["/debug/logs", "/admin/logs"],
  ["/backups", "/admin/backups"],
  ["/devices", "/admin/devices"],
  ["/skills", "/admin/skills"],
  ["/usage", "/admin/usage"],
  ["/voice", "/admin/voice-harness"],
];

/**
 * The Admin path a legacy path maps to, or null when the path did not move.
 * Matches on a whole path segment, so `/manage/memories` never matches the
 * `/manage/me`-shaped prefix of another entry.
 */
export function adminRouteForLegacyPath(pathname: string): string | null {
  for (const [from, to] of LEGACY_ROUTE_MAP) {
    if (pathname === from) return to;
    if (pathname.startsWith(from + "/")) return to + pathname.slice(from.length);
  }
  return null;
}
