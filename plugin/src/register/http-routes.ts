import { composeAgentsIntoConfig } from "../config-write.js";
import * as fs from "fs/promises";
import * as os from "os";
import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import { jobsHttpHandler } from "../http-handler.js";
import { serveFileHttpHandler } from "../tools/serve-file.js";
import { initHostSite, reconcileHostApps } from "../tools/host-site.js";
import { readSiteSettings, toClientSettings } from "../site-settings.js";
import { createBrandingHttpHandler, readBrandingIndex } from "../branding/index.js";
import { handleWorkspaceOAuthCallback } from "../tools/workspace-sync.js";
import { avatarAssetsDir, avatarPoolDir } from "../agent-provision.js";
import { workspaceDir as resolveWorkspaceDir } from "../openclaw-paths.js";
import {
  configureProjectAvatarStorage,
  handleProjectAvatarHttpRequest,
} from "../project-avatars.js";
import { registerEasyAdminCompatibilityRoute } from "../easy-admin/compat-http.js";

/**
 * Register every HTTP route the plugin owns:
 *
 *   - `/internal/...` — legacy site, domain and binding compatibility routes,
 *     restricted to the configured internal listener and shared secret
 *   - `/__jobs__/...` — workspace file serving with range requests +
 *     chunked upload sessions + voice session/credential endpoints
 *   - `/__files__/...` — generic file-serve handler (skill assets,
 *     workspace media). The handler also dispatches host_site
 *     directory mounts on a token-match, so multi-file static sites
 *     piggy-back on this same route (see plugin/src/tools/host-site.ts).
 *   - `/__branding__/...` — operator-customisable branding assets
 *     (logo, favicon, theme) read from a stateDir-rooted directory
 *   - `/__avatars__/<agentId>` — agent avatar lookup. Replaces the
 *     inline base64 data URL that `agents.list` used to embed (G1 fork
 *     patch in openclaw/src/gateway/session-utils.ts). The UI lazy-loads
 *     each avatar on demand via a normal <img> fetch.
 *     Project images and cached project icons share this hosted-asset route.
 *   - `/oauth/callback` (+ legacy alias) — workspace OAuth callback
 *     (Google Drive, Dropbox, etc.)
 *
 * The avatar handler does its own path-traversal guard (the resolved
 * avatar path must stay inside the workspace directory) so a crafted
 * agentId can't be used to read arbitrary files.
 */
export function registerHttpRoutes(api: OpenClawPluginApi, stateDir: string): void {
  configureProjectAvatarStorage(stateDir);
  registerEasyAdminCompatibilityRoute(api);
  api.registerHttpRoute({
    path: "/__jobs__",
    handler: jobsHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  initHostSite(stateDir, api);
  // Autostart permanently-hosted apps so a gateway/pod restart doesn't take the
  // operator's properties down. The container only relaunches the gateway on
  // boot, so this in-process reconciler IS the autostart. Guarded so an
  // in-process SIGUSR1 restart (OPENCLAW_NO_RESPAWN=1) doesn't double-run, and
  // fired async so it never blocks plugin registration.
  const bootGlobal = globalThis as Record<string, unknown>;
  if (!bootGlobal.__hostAppReconcilerStarted) {
    bootGlobal.__hostAppReconcilerStarted = true;
    void reconcileHostApps()
      .then((r) => {
        if (r.total > 0) api.logger.info(`[host_site] autostart: launched ${r.launched}/${r.total} permanent app(s)`);
      })
      .catch((err) =>
        api.logger.warn(
          `[host_site] boot autostart failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }
  api.registerHttpRoute({
    path: "/__files__",
    handler: serveFileHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  api.registerHttpRoute({
    path: "/__branding__",
    handler: createBrandingHttpHandler(stateDir, async () => {
      const s = await readSiteSettings(stateDir);
      // Same client shape as the site.settings.get RPC: has* flags from the
      // materialised index, no image dataURLs. This endpoint is reachable
      // without the gateway bearer token (favicons/manifest load pre-auth),
      // and the login screen reads it to brand itself before sign-in — the
      // raw settings must never be echoed here. helpUrl is omitted too:
      // nothing pre-auth consumes it, and this route serves with CORS *,
      // so the operator's help-desk URL stays off the anonymous surface.
      const client = toClientSettings(s, await readBrandingIndex(stateDir), { includeHelpUrl: false });
      return {
        siteName: s.siteName,
        siteDescription: s.siteDescription,
        accentColor: s.accentColor,
        version: s.updatedAt ?? 0,
        hasLogo: client.hasSiteLogo,
        hasIconAssets: client.hasSiteIcon,
        settingsJson: client,
      };
    }),
    auth: "plugin",
    match: "prefix",
  });

  // Agent avatar HTTP route. The gateway's `agents.list` RPC used to
  // embed each agent's avatar.webp as an inline base64 data URL, which
  // broke the connection for tenants with many agents (see G1 fork patch
  // in openclaw/src/gateway/session-utils.ts). agents.list now returns a
  // URL pointing at this route instead, and the UI lazy-loads each
  // avatar on demand via a normal <img> fetch.
  const agentAvatarHttpHandler = async (req: any, res: any) => {
    try {
      if (await handleProjectAvatarHttpRequest(api, req, res)) return;
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      // Path shape: /__avatars__/<agentId>
      const match = parsedUrl.pathname.match(/^\/__avatars__\/([^/]+)\/?$/);
      if (!match) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      const agentId = decodeURIComponent(match[1] ?? "");
      if (!agentId) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("bad agent id");
        return;
      }
      // Resolve workspace dir and join with the configured avatar filename
      // from openclaw.json. Default to 'avatar.webp' if not specified.
      //
      // Try the plugin's stateDir first so `--profile dev`
      // (stateDir=~/.openclaw-dev) finds dev agents. Then fall back to the
      // EasyClaw home dir, because on K8s deployments OPENCLAW_STATE_DIR is
      // set to a per-pod data volume (e.g. /data/state) but the gateway core
      // still writes openclaw.json under $HOME/.openclaw — without this
      // fallback the avatar handler 404s every agent on every tenant.
      const openclawHome =
        process.env.OPENCLAW_HOME?.trim() ||
        nodePath.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), ".openclaw");
      const configCandidates = [nodePath.join(stateDir, "openclaw.json")];
      const homeConfig = nodePath.join(openclawHome, "openclaw.json");
      if (homeConfig !== configCandidates[0]) configCandidates.push(homeConfig);
      let avatarFilename = "avatar.webp";
      let workspaceDir: string | undefined;
      // Files-only agent storage (the default since 2026-06): the agent's
      // registration lives at <stateDir>/agents/<id>/agent.json. Read it
      // directly off the captured stateDir param FIRST — composeAgentsIntoConfig
      // resolves the agents dir through the module-global getStateDir(), which
      // in this handler's serving realm can fall back to ~/.openclaw and miss
      // every file-backed agent (seen live on k8s tenants: /data/state/agents
      // holds the files while ~/.openclaw/agents is a stale empty tree, so
      // every avatar 404'd). The param is resolved once at boot from the
      // gateway runtime and is the reliable root; this read also picks up a
      // custom identity.avatar filename that a compose miss would drop.
      try {
        const raw = await fs.readFile(
          nodePath.join(stateDir, "agents", agentId, "agent.json"),
          "utf-8",
        );
        const entry = (JSON.parse(raw) as { agent?: Record<string, any> })?.agent;
        if (entry) {
          if (typeof entry.workspace === "string" && entry.workspace) {
            workspaceDir = entry.workspace;
          }
          const configured =
            typeof entry.identity?.avatar === "string" ? entry.identity.avatar.trim() : "";
          if (configured) avatarFilename = configured;
        }
      } catch { /* no registration file (legacy array mode) — use the config read below */ }
      if (!workspaceDir) {
        for (const configPath of configCandidates) {
          try {
            const config = composeAgentsIntoConfig(JSON.parse(await fs.readFile(configPath, "utf-8")));
            const agent = (config?.agents?.list ?? []).find(
              (a: any) => a?.id === agentId || (a?.default && agentId === "main"),
            );
            if (!agent) continue;
            if (agent.workspace) workspaceDir = agent.workspace;
            const configured =
              typeof agent.identity?.avatar === "string" ? agent.identity.avatar.trim() : "";
            if (configured) avatarFilename = configured;
            if (workspaceDir) break;
          } catch { /* try next candidate */ }
        }
      }

      // Fallback for "core" agents (engram, etc.) that aren't in
      // openclaw.json::agents.list. They live at
      // {stateDir}/agents/<id>/profile.json with an `avatarAsset` field
      // pointing to a file inside the plugin's assets/avatars/ dir
      // (registered in agent-provision.ts). Serve that file directly.
      if (!workspaceDir) {
        try {
          const profilePath = nodePath.join(stateDir, "agents", agentId, "profile.json");
          const profile = JSON.parse(await fs.readFile(profilePath, "utf-8"));
          const asset = typeof profile?.avatarAsset === "string" ? profile.avatarAsset.trim() : "";
          if (asset) {
            const assetPath = nodePath.resolve(avatarAssetsDir(), asset);
            const assetsRoot = nodePath.resolve(avatarAssetsDir());
            if (assetPath.startsWith(assetsRoot + nodePath.sep)) {
              try {
                const data = await fs.readFile(assetPath);
                const ext = nodePath.extname(assetPath).toLowerCase();
                const ct = ext === ".webp" ? "image/webp"
                  : ext === ".png" ? "image/png"
                  : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
                  : ext === ".gif" ? "image/gif"
                  : ext === ".svg" ? "image/svg+xml"
                  : "application/octet-stream";
                res.writeHead(200, {
                  "Content-Type": ct,
                  "Content-Length": data.length,
                  "Cache-Control": "public, max-age=300",
                });
                res.end(data);
                return;
              } catch { /* asset not on disk, continue to default workspace fallback */ }
            }
          }
        } catch { /* no per-agent profile, continue */ }
      }

      if (!workspaceDir) {
        // HOME-relative on purpose: agent workspaces live under
        // $HOME/.openclaw/workspaces even when OPENCLAW_STATE_DIR points
        // elsewhere (k8s /data/state) — the provisioner writes avatar.webp
        // there (agent-provision copyAvatarToWorkspace) and the gateway
        // resolves workspaces from HOME, never the state dir. Joining
        // stateDir here pointed at /data/state/workspaces (empty on k8s)
        // and 404'd every agent whose registration lookup missed.
        workspaceDir = resolveWorkspaceDir(agentId);
      }
      // Guard against path traversal: the resolved avatar path must be
      // inside the workspace directory.
      let avatarPath = nodePath.resolve(workspaceDir, avatarFilename);
      const workspaceRoot = nodePath.resolve(workspaceDir);
      if (!avatarPath.startsWith(workspaceRoot + nodePath.sep) && avatarPath !== workspaceRoot) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("invalid avatar path");
        return;
      }
      let data: Buffer;
      try {
        data = await fs.readFile(avatarPath);
      } catch {
        const fallbackPath = nodePath.resolve(workspaceDir, "avatar.webp");
        if (fallbackPath !== avatarPath) {
          try {
            data = await fs.readFile(fallbackPath);
            avatarPath = fallbackPath;
          } catch {
            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("avatar not found");
            return;
          }
        } else {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("avatar not found");
          return;
        }
      }
      // Guess a content type from the extension. WebP is the default.
      const ext = nodePath.extname(avatarPath).toLowerCase();
      const contentType =
        ext === ".webp"
          ? "image/webp"
          : ext === ".png"
            ? "image/png"
            : ext === ".jpg" || ext === ".jpeg"
              ? "image/jpeg"
              : ext === ".gif"
                ? "image/gif"
                : ext === ".svg"
                  ? "image/svg+xml"
                  : "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": data.length,
        "Cache-Control": "public, max-age=300",
      });
      res.end(data);
    } catch (err) {
      api.logger.warn(
        `[__avatars__] handler error: ${err instanceof Error ? err.message : String(err)}`,
      );
      try {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("server error");
      } catch { /* ignore */ }
    }
  };
  api.registerHttpRoute({
    path: "/__avatars__",
    handler: agentAvatarHttpHandler,
    auth: "plugin",
    match: "prefix",
  });

  // Spare avatar-pool HTTP route. Serves a bundled pool image by slug from
  // plugin/assets/avatar-pool/<slug>.webp, so the Forge UI (and avatar_browse's
  // `imageUrl`) can show pool previews without inlining base64 into RPC
  // responses. Slug is whitelisted to kebab-case and the resolved path is
  // prefix-checked against the pool dir to block traversal.
  const avatarPoolHttpHandler = async (req: any, res: any) => {
    try {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      // Path shape: /__avatar-pool__/<slug>[.webp]
      const match = parsedUrl.pathname.match(/^\/__avatar-pool__\/([a-z0-9][a-z0-9-]*)(?:\.webp)?\/?$/);
      if (!match) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      const slug = match[1] ?? "";
      const poolRoot = nodePath.resolve(avatarPoolDir());
      const filePath = nodePath.resolve(poolRoot, `${slug}.webp`);
      if (!filePath.startsWith(poolRoot + nodePath.sep)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("invalid slug");
        return;
      }
      let data: Buffer;
      try {
        data = await fs.readFile(filePath);
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("avatar not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/webp",
        "Content-Length": data.length,
        "Cache-Control": "public, max-age=86400",
      });
      res.end(data);
    } catch (err) {
      api.logger.warn(
        `[__avatar-pool__] handler error: ${err instanceof Error ? err.message : String(err)}`,
      );
      try {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("server error");
      } catch { /* ignore */ }
    }
  };
  api.registerHttpRoute({
    path: "/__avatar-pool__",
    handler: avatarPoolHttpHandler,
    auth: "plugin",
    match: "prefix",
  });

  const oauthCallbackHandler = async (req: any, res: any) => {
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const result = await handleWorkspaceOAuthCallback({
      code: parsedUrl.searchParams.get("code") ?? undefined,
      error: parsedUrl.searchParams.get("error") ?? undefined,
      state: parsedUrl.searchParams.get("state") ?? undefined,
    });
    res.writeHead(result.statusCode, { "Content-Type": "text/html; charset=utf-8" });
    res.end(result.html);
  };
  api.registerHttpRoute({
    path: "/oauth/callback",
    handler: oauthCallbackHandler,
    auth: "plugin",
  });
  // Backward-compatible alias for older generated callback URLs.
  api.registerHttpRoute({
    path: "/plugin/team-orchestration/oauth/callback",
    handler: oauthCallbackHandler,
    auth: "plugin",
  });
}
