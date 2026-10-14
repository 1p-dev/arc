/**
 * Tool: whatsapp_connect
 *
 * End-to-end WhatsApp connection tool that solves the QR display problem.
 *
 * The built-in `whatsapp_login` tool returns the QR as a ~10KB base64 data URL.
 * Agents cannot reliably copy that base64 into another tool call (LLM output
 * truncation), and chat UIs block data: URIs via CSP. This tool:
 *
 *   1. Calls the WhatsApp login API directly (same process)
 *   2. Saves the QR PNG to disk
 *   3. Registers it with serve_file for a public URL
 *   4. Returns just the URL -- the agent never handles base64
 *
 * Available to the main agent only.
 *
 * Moved from the plugin in plugin-migration chunk 16
 * (`src/tools/whatsapp-connect.ts`); the body is the plugin's.
 * `serveFilePath` and `removeServedFile` come straight from `serve-file.ts`
 * beside it -- chunk 14 moved that here, and a runtime module must never reach
 * through the `player-one-hosting` seam to a module in its own tree. The three canon
 * helpers below are the const arrows the `player-one-paths` seam exposed, kept as
 * local aliases so every call site is unchanged.
 * `plugin/src/register-agent-tools.ts` still registers the tool, through
 * `player-one/plugin-sdk/player-one-whatsapp-connect`, until chunk 23 moves that registrar.
 */

import * as fsSync from "fs";
import * as fs from "fs/promises";
import { createRequire } from "node:module";
import * as path from "path";
import { playerOneStatePath, resolvePlayerOneConfigPath, resolvePlayerOneStateDir } from "../../canon/paths.js";
import { resolveCredentialLayout } from "../../config/credential-paths.js";
import { resolveManagedPlayerOneTmpDir } from "../../infra/managed-temp.js";
import { resolvePlayerOneDistDir } from "../../platform/dist-path.js";
import { removeServedFile, serveFilePath } from "./serve-file.js";

// A real Node.js require() for this ES module. esbuild's __require shim throws
// in ESM contexts; createRequire bypasses that. Used for the package lookup
// that finds the shipped dist, and to load the extension itself.
const _nodeRequire = createRequire(import.meta.url);

const getConfigPath = (): string => resolvePlayerOneConfigPath();
const getStateDir = (): string => resolvePlayerOneStateDir();
const statePath = playerOneStatePath;

// ── Dynamic import of whatsapp extension ─────────────────────────────────

/**
 * Where the compiled WhatsApp login API can be, in order of preference.
 *
 * Both real locations are RESOLVED rather than spelled out, because instances
 * lay out their filesystems differently and a path that works on one host
 * proves nothing about another:
 *
 *  1. the extensions the runtime build ships, under the running dist
 *     directory. `resolvePlayerOneDistDir` is the same probe the boot warm-up
 *     uses -- ask the module system for the package (`easy`, then `openclaw`
 *     for an image built before the rename), fall back to the process entry
 *     point, and only then to the image's own layout. It answers `/app/dist`
 *     on a container and the install directory on bare metal, without either
 *     being written here.
 *  2. anything installed into the RESOLVED state directory: the symlink the
 *     Docker auto-install creates, and the one `1p plugins install`
 *     creates on bare metal. `playerOneStatePath` is the canon resolver, so a split
 *     layout -- state directory somewhere other than the config home -- lands
 *     under the state directory rather than under `$HOME`.
 *
 * IMPORTANT: only `.js` files work. `createRequire` here is plain Node.js, not
 * jiti-enhanced, so it cannot load `.ts` sources. The runtime loads `.ts` via
 * jiti; this tool does not.
 *
 * Exported for the test that pins the two resolutions; it is deliberately NOT
 * on the `player-one-whatsapp-connect` seam.
 */
export function whatsappModulePaths(): string[] {
  const distDir = resolvePlayerOneDistDir(_nodeRequire.resolve, process.argv[1]);
  return [
    path.join(distDir, "extensions", "whatsapp", "login-qr-api.js"),
    statePath("extensions", "whatsapp", "login-qr-api.js"),
    // LAST, and behind both resolvers on purpose. A documented read-only
    // fallback for tenant images installed before the state-dir resolver was
    // wired through this tool, where the symlink sits at the k8s layout while
    // the resolved state directory points elsewhere. On any instance whose
    // state directory IS this path, candidate 2 already produced it and the
    // dedupe below drops this one. Never reached on bare metal, where nothing
    // is at /data/state.
    "/data/state/extensions/whatsapp/login-qr-api.js",
  ].filter((candidate, index, all) => all.indexOf(candidate) === index);
}

interface LoginResult {
  qrDataUrl?: string;
  message: string;
}

interface WaitResult {
  connected: boolean;
  message: string;
}

interface WhatsAppLoginApi {
  startWebLoginWithQr(opts: { timeoutMs?: number; force?: boolean }): Promise<LoginResult>;
  waitForWebLogin(opts: { timeoutMs?: number }): Promise<WaitResult>;
}

let _waApi: WhatsAppLoginApi | null = null;
let _waApiChecked = false;

async function getWhatsAppApi(): Promise<WhatsAppLoginApi | null> {
  if (_waApiChecked) {
    return _waApi;
  }
  _waApiChecked = true;

  for (const p of whatsappModulePaths()) {
    try {
      if (!fsSync.existsSync(p)) {
        continue;
      }

      // Try native require() via createRequire (works for CJS and jiti-loaded TS)
      try {
        const mod = _nodeRequire(p);
        if (typeof mod.startWebLoginWithQr === "function" && typeof mod.waitForWebLogin === "function") {
          _waApi = mod;
          return _waApi;
        }
      } catch {
        // require() failed (e.g. target is ESM). Try dynamic import().
      }

      // Dynamic import() for ESM modules (e.g. Player One dist on bare metal).
      // Use Function() to prevent esbuild from transforming the import.
      try {
        // oxlint-disable-next-line typescript/no-implied-eval -- a bundler-proof dynamic import, not user input.
        const dynamicImport = new Function("p", "return import(p)") as (p: string) => Promise<any>;
        const mod = await dynamicImport(p);
        if (typeof mod.startWebLoginWithQr === "function" && typeof mod.waitForWebLogin === "function") {
          _waApi = mod;
          return _waApi;
        }
      } catch {
        // import() also failed, try next path
      }
    } catch {
      // Path check failed, try next
    }
  }
  return null;
}

// ── QR file management ───────────────────────────────────────────────────

const QR_DIR = resolveManagedPlayerOneTmpDir();
let _activeQrToken: string | null = null;

function extractBase64FromDataUrl(dataUrl: string): string | null {
  const match = dataUrl.match(/^data:image\/png;base64,(.+)$/);
  return match ? match[1] : null;
}

async function saveQrPng(dataUrl: string): Promise<string> {
  const base64 = extractBase64FromDataUrl(dataUrl);
  if (!base64) {
    throw new Error("Invalid QR data URL");
  }

  if (!fsSync.existsSync(QR_DIR)) {
    fsSync.mkdirSync(QR_DIR, { recursive: true });
  }
  const filePath = path.join(QR_DIR, `whatsapp-qr-${Date.now()}.png`);
  const buf = Buffer.from(base64, "base64");
  await fs.writeFile(filePath, buf);
  return filePath;
}

// ── Tool definition ──────────────────────────────────────────────────────

const WhatsAppConnectInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["start", "wait", "status", "disconnect"],
      description:
        "start: generate a QR code and return a scannable URL. wait: wait for the user to scan the QR. status: check if WhatsApp is connected. disconnect: unlink WhatsApp and clear credentials.",
    },
    force: {
      type: "boolean",
      description: "Force a new QR even if already linked (default false).",
    },
    timeoutMs: {
      type: "number",
      description: "Timeout in ms for waiting (default 120000 for wait, 30000 for start).",
    },
  },
} as const;

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(code: string, message: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error: code, message }) }] };
}

export function createWhatsAppConnectTool(_sessionKey?: string) {
  return {
    name: "whatsapp_connect",
    label: "WhatsApp Connect",
    description:
      "Connect or disconnect WhatsApp. Use 'start' to generate a scannable QR code URL, 'wait' to confirm the scan, 'status' to check connection, 'disconnect' to unlink and clear credentials. IMPORTANT: before calling 'start', you must configure channels.whatsapp with dmPolicy 'allowlist' and the user's phone number in allowFrom. The tool will refuse to generate a QR if the policy is unsafe.",
    parameters: WhatsAppConnectInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as string;

      const api = await getWhatsAppApi();
      if (!api) {
        return fail(
          "whatsapp_not_installed",
          "WhatsApp extension is not installed. Install it with: 1p plugins install whatsapp",
        );
      }

      try {
        switch (action) {
          case "start": {
            // Check dmPolicy BEFORE generating QR.
            // Refuse if it's "pairing" (default) or not configured.
            try {
              const configPath = getConfigPath();
              const configRaw = fsSync.readFileSync(configPath, "utf-8");
              const config = JSON.parse(configRaw);
              const wa = config?.channels?.whatsapp;
              const dmPolicy = wa?.dmPolicy;
              const allowFrom = wa?.allowFrom;

              if (!wa || !wa.enabled) {
                return fail(
                  "not_configured",
                  "WhatsApp channel is not enabled. Configure it first with gateway({ action: 'config.patch', raw: JSON.stringify({ channels: { whatsapp: { enabled: true, dmPolicy: 'allowlist', allowFrom: ['+<phone>'], groupPolicy: 'disabled' } } }) }). Ask the user for their phone number first.",
                );
              }

              if (dmPolicy === "pairing" || (!dmPolicy && !allowFrom?.length)) {
                return fail(
                  "unsafe_policy",
                  "BLOCKED: dmPolicy is 'pairing' (or not set), which means anyone can message the agent. You MUST set dmPolicy to 'allowlist' with the user's phone number in allowFrom BEFORE generating a QR. Use gateway({ action: 'config.patch', raw: JSON.stringify({ channels: { whatsapp: { dmPolicy: 'allowlist', allowFrom: ['+<phone>'] } } }) }). Ask the user for their number first.",
                );
              }

              if (dmPolicy === "allowlist" && (!Array.isArray(allowFrom) || allowFrom.length === 0)) {
                return fail(
                  "empty_allowlist",
                  "dmPolicy is 'allowlist' but allowFrom is empty. Add the user's phone number: gateway({ action: 'config.patch', raw: JSON.stringify({ channels: { whatsapp: { allowFrom: ['+<phone>'] } } }) }).",
                );
              }
            } catch {
              // Config read failed -- allow through (might be Docker with different path)
            }

            // Clean up previous QR
            if (_activeQrToken) {
              removeServedFile(_activeQrToken);
              _activeQrToken = null;
            }

            const result = await api.startWebLoginWithQr({
              force: (params.force as boolean) ?? false,
              timeoutMs: (params.timeoutMs as number) ?? 30_000,
            });

            if (!result.qrDataUrl) {
              return ok({
                qrUrl: null,
                message: result.message,
                hint: "WhatsApp may already be connected. Use action 'status' to check.",
              });
            }

            // Save QR PNG to disk and serve it
            const filePath = await saveQrPng(result.qrDataUrl);
            const entry = serveFilePath(filePath, {
              contentType: "image/png",
              filename: "whatsapp-qr.png",
              ttlMinutes: 3,
              // The QR image was written for this serve and goes with it.
              ownsFile: true,
              servedFor: "whatsapp login QR",
            });
            _activeQrToken = entry.token;

            const url = `/__files__/${entry.token}/${encodeURIComponent(entry.filename)}`;

            return ok({
              qrUrl: url,
              qrMarkdown: `![WhatsApp QR Code](${url})`,
              expiresAt: new Date(entry.expiresAt).toISOString(),
              message: result.message,
              instructions:
                "IMPORTANT: You MUST include the qrMarkdown value above verbatim in your response so the QR image renders inline in the chat. The user cannot see tool results directly.",
            });
          }

          case "wait": {
            const result = await api.waitForWebLogin({
              timeoutMs: (params.timeoutMs as number) ?? 120_000,
            });

            // Clean up served QR on success
            if (result.connected && _activeQrToken) {
              removeServedFile(_activeQrToken);
              _activeQrToken = null;
            }

            return ok({
              connected: result.connected,
              message: result.message,
            });
          }

          case "status": {
            // Quick check: try to start login without force.
            // If already linked, it returns a message saying so.
            const result = await api.startWebLoginWithQr({ force: false });
            const isConnected = !result.qrDataUrl && result.message.includes("already linked");

            return ok({
              connected: isConnected,
              message: result.message,
            });
          }

          case "disconnect": {
            // Preferred path: the runtime's full logout flow via the in-process
            // bridge published in server.impl.ts -- stops the live inbound
            // listener, clears creds through the extension's logoutAccount, and
            // marks the account logged-out so the auto-restart loop stays
            // quiet. Same flow as the native channels.logout RPC. No runtime
            // restart needed afterwards.
            const logout = (
              globalThis as {
                __g1_logoutChannelAccount?: (channel: string, accountId?: string) => Promise<{ cleared: boolean }>;
              }
            ).__g1_logoutChannelAccount;
            if (logout) {
              try {
                const result = await logout("whatsapp");
                return ok({
                  disconnected: true,
                  cleared: result.cleared,
                  message: result.cleared
                    ? "WhatsApp unlinked: listener stopped and credentials cleared. No gateway restart needed."
                    : "WhatsApp listener stopped; no stored credentials found (was already disconnected).",
                  hint: "Tell the user to also remove the device on their phone (WhatsApp → Settings → Linked Devices) so it stops counting against their linked-device cap. They can re-link any time with 'start'.",
                });
              } catch {
                // fall through to the legacy file-clearing path
              }
            }

            // Fallback (bridge unavailable -- e.g. older runtime): delete the
            // auth directories directly. This cannot stop the in-memory
            // listener, hence the restart recommendation.
            const credentialDirs = resolveCredentialLayout({
              stateDir: getStateDir(),
            }).allCredentialDirs.map((root) => path.join(root, "whatsapp"));

            let cleared = 0;
            for (const dir of credentialDirs) {
              if (fsSync.existsSync(dir)) {
                await fs.rm(dir, { recursive: true, force: true });
                cleared++;
              }
            }

            if (cleared === 0) {
              return ok({
                disconnected: false,
                message: "No WhatsApp credentials found -- already disconnected.",
              });
            }

            return ok({
              disconnected: true,
              message: "WhatsApp unlinked. Credentials cleared. The gateway should be restarted for a clean state.",
              hint: "Tell the user WhatsApp is disconnected. They can re-link any time with 'start'.",
            });
          }

          default:
            return fail("unknown_action", `Unknown action: ${action}`);
        }
      } catch (err: any) {
        return fail("error", err.message);
      }
    },
  };
}
