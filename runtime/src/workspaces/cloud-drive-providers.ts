import type { OAuthProvider } from "../orchestration/types.js";

/**
 * What the workspace sync side knows about each cloud drive: the connection
 * adapter that signs it in, the rclone backend it runs on, the seed of its
 * deterministic setup chat, and the non-secret backend options a remote may
 * carry. Google Drive rides the tenant's Google Workspace connection; the
 * others are the user's own OAuth app (`connections/cloud-drive/`).
 */
export type CloudDriveProviderInfo = {
  label: string;
  adapter: string;
  backend: string;
  /** Hashed with the project into the setup chat's key; Google Drive keeps its original seed so its chat is unchanged. */
  setupSeed: string;
  /** Option name to its validator: the only keys a remote's `connectionOptions` may hold. */
  remoteOptions: Readonly<Record<string, (value: string) => boolean>>;
  /** Options the backend always takes, not the person's to set. */
  fixedOptions?: Readonly<Record<string, string>>;
};

const OPAQUE_ID = (value: string) => /^[A-Za-z0-9!._-]{1,200}$/u.test(value);

export const CLOUD_DRIVE_PROVIDERS: Readonly<Record<OAuthProvider, CloudDriveProviderInfo>> = {
  gdrive: {
    label: "Google Drive",
    adapter: "google-workspace",
    backend: "drive",
    setupSeed: "google-drive",
    remoteOptions: {},
    fixedOptions: { scope: "drive" },
  },
  dropbox: {
    label: "Dropbox",
    adapter: "dropbox",
    backend: "dropbox",
    setupSeed: "dropbox",
    remoteOptions: { root_namespace: (value) => /^[0-9]{1,32}$/u.test(value) },
  },
  onedrive: {
    label: "OneDrive",
    adapter: "onedrive",
    backend: "onedrive",
    setupSeed: "onedrive",
    remoteOptions: {
      drive_id: OPAQUE_ID,
      drive_type: (value) => ["personal", "business", "documentLibrary"].includes(value),
    },
  },
  box: {
    label: "Box",
    adapter: "box",
    backend: "box",
    setupSeed: "box",
    remoteOptions: {},
  },
};

/**
 * The remote options a provider allows, validated and in a canonical order, or
 * a refusal. Anything else (a `token_url`, a `client_secret`, a key with a
 * comma or quote in it) never reaches an rclone connection string.
 */
export function normalizeRemoteOptions(provider: OAuthProvider, options: unknown): Record<string, string> {
  if (options === undefined || options === null) {
    return {};
  }
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new Error("remote_options_invalid");
  }
  const allowed = CLOUD_DRIVE_PROVIDERS[provider].remoteOptions;
  const normalized: Record<string, string> = {};
  for (const key of Object.keys(options as Record<string, unknown>).toSorted()) {
    const value = (options as Record<string, unknown>)[key];
    const valid = Object.hasOwn(allowed, key) ? allowed[key] : undefined;
    if (!valid || typeof value !== "string" || !valid(value)) {
      throw new Error("remote_options_invalid");
    }
    normalized[key] = value;
  }
  return normalized;
}
