import fs from "node:fs";
import path from "node:path";
import type { BrowserProfileConfig, PlayerOneConfig } from "../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import { deriveDefaultBrowserCdpPortRange } from "../config/port-defaults.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveUserPath } from "../utils.js";
import { browserStopKey, trackBrowserStop } from "./browser-stops.js";
import { resolvePlayerOneUserDataDir } from "./chrome.js";
import { parseHttpUrl, resolveProfile } from "./config.js";
import {
  BrowserConflictError,
  BrowserProfileNotFoundError,
  BrowserResourceExhaustedError,
  BrowserValidationError,
} from "./errors.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import { allocateCdpPort, allocateColor, getUsedColors, getUsedPorts, isValidProfileName } from "./profiles.js";
import type { BrowserRouteContext, ProfileStatus } from "./server-context.js";
import { movePathToTrash } from "./trash.js";

export type CreateProfileParams = {
  name: string;
  color?: string;
  cdpUrl?: string;
  userDataDir?: string;
  driver?: "player-one" | "existing-session";
};

export type CreateProfileResult = {
  ok: true;
  profile: string;
  transport: "cdp" | "chrome-mcp";
  cdpPort: number | null;
  cdpUrl: string | null;
  userDataDir: string | null;
  color: string;
  isRemote: boolean;
};

export type DeleteProfileResult = {
  ok: true;
  profile: string;
  deleted: boolean;
  /** Present when the profile was removed from config and memory, but its local data folder could not be moved to Trash. */
  leftBehindDir?: string;
};

const log = createSubsystemLogger("browser").child("profiles");
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

const cdpPortRange = (resolved: {
  controlPort: number;
  cdpPortRangeStart?: number;
  cdpPortRangeEnd?: number;
}): { start: number; end: number } => {
  const start = resolved.cdpPortRangeStart;
  const end = resolved.cdpPortRangeEnd;
  if (
    typeof start === "number" &&
    Number.isFinite(start) &&
    Number.isInteger(start) &&
    typeof end === "number" &&
    Number.isFinite(end) &&
    Number.isInteger(end) &&
    start > 0 &&
    end >= start &&
    end <= 65535
  ) {
    return { start, end };
  }

  return deriveDefaultBrowserCdpPortRange(resolved.controlPort);
};

// What these writers call themselves in the `Config overwrite:` journal line.
// Every write path outside `agents.*` read `writer=unlabelled` until #664, so
// an unexpected config change could be attributed only by log adjacency --
// which has now named the wrong code three times.
const PROFILES_CREATE_WRITER_LABEL = "browser/profiles.create";
const PROFILES_DELETE_WRITER_LABEL = "browser/profiles.delete";

export function createBrowserProfilesService(ctx: BrowserRouteContext) {
  const listProfiles = async (): Promise<ProfileStatus[]> => {
    return await ctx.listProfiles();
  };

  const createProfile = async (params: CreateProfileParams): Promise<CreateProfileResult> => {
    const name = params.name.trim();
    const rawCdpUrl = params.cdpUrl?.trim() || undefined;
    const rawUserDataDir = params.userDataDir?.trim() || undefined;
    const normalizedUserDataDir = rawUserDataDir ? resolveUserPath(rawUserDataDir) : undefined;
    const driver = params.driver === "existing-session" ? "existing-session" : undefined;

    if (!isValidProfileName(name)) {
      throw new BrowserValidationError("invalid profile name: use lowercase letters, numbers, and hyphens only");
    }

    const state = ctx.state();
    const resolvedProfiles = state.resolved.profiles;
    if (name in resolvedProfiles) {
      throw new BrowserConflictError(`profile "${name}" already exists`);
    }

    if (normalizedUserDataDir && driver !== "existing-session") {
      throw new BrowserValidationError("driver=existing-session is required when userDataDir is provided");
    }
    if (normalizedUserDataDir && !fs.existsSync(normalizedUserDataDir)) {
      throw new BrowserValidationError(`browser user data directory not found: ${normalizedUserDataDir}`);
    }

    let parsedCdpUrl: ReturnType<typeof parseHttpUrl> | undefined;
    if (rawCdpUrl) {
      try {
        parsedCdpUrl = parseHttpUrl(rawCdpUrl, "browser.profiles.cdpUrl");
      } catch (err) {
        throw new BrowserValidationError(String(err));
      }
      if (driver === "existing-session") {
        throw new BrowserValidationError(
          "driver=existing-session does not accept cdpUrl; it attaches via the Chrome MCP auto-connect flow",
        );
      }
    }

    // Refuse creating a local managed profile over an existing user-data folder
    // (for example one left behind by a failed Trash move) so a new profile with
    // the same name cannot silently inherit old cookies or sign-ins.
    if (!rawCdpUrl && driver !== "existing-session") {
      const userDataDir = resolvePlayerOneUserDataDir(name);
      const profileDir = path.dirname(userDataDir);
      if (fs.existsSync(userDataDir) || fs.existsSync(profileDir)) {
        const existingDir = fs.existsSync(userDataDir) ? userDataDir : profileDir;
        throw new BrowserConflictError(
          `browser profile data directory already exists for "${name}" (${existingDir}); remove or move it before reusing this profile name`,
        );
      }
    }

    // Mutate the fresh config under the config lock so concurrent writers are
    // preserved even during a held runtime snapshot refresh.
    let refusal: Error | null = null;
    const created = await mutateConfigFile<BrowserProfileConfig>(
      (config) => {
        refusal = null;
        const fresh = config as PlayerOneConfig;
        const rawProfiles = fresh.browser?.profiles ?? {};
        if (name in rawProfiles) {
          refusal = new BrowserConflictError(`profile "${name}" already exists`);
          return SKIP_WRITE;
        }

        const combinedProfiles = { ...resolvedProfiles, ...rawProfiles };
        const usedColors = getUsedColors(combinedProfiles);
        const profileColor = params.color && HEX_COLOR_RE.test(params.color) ? params.color : allocateColor(usedColors);

        let profileConfig: BrowserProfileConfig;
        if (parsedCdpUrl) {
          profileConfig = {
            cdpUrl: parsedCdpUrl.normalized,
            ...(driver ? { driver } : {}),
            color: profileColor,
          };
        } else if (driver === "existing-session") {
          // existing-session uses Chrome MCP auto-connect; no CDP port needed
          profileConfig = {
            driver,
            attachOnly: true,
            ...(normalizedUserDataDir ? { userDataDir: normalizedUserDataDir } : {}),
            color: profileColor,
          };
        } else {
          const usedPorts = getUsedPorts(combinedProfiles);
          const range = cdpPortRange(state.resolved);
          const cdpPort = allocateCdpPort(usedPorts, range);
          if (cdpPort === null) {
            refusal = new BrowserResourceExhaustedError("no available CDP ports in range");
            return SKIP_WRITE;
          }
          profileConfig = {
            cdpPort,
            ...(driver ? { driver } : {}),
            color: profileColor,
          };
        }

        config.browser = {
          ...fresh.browser,
          profiles: {
            ...rawProfiles,
            [name]: profileConfig,
          },
        };
        return profileConfig;
      },
      { label: PROFILES_CREATE_WRITER_LABEL },
    );

    if (refusal) {
      throw refusal;
    }
    if (created === SKIP_WRITE) {
      throw new BrowserConflictError(`profile "${name}" already exists`);
    }

    state.resolved.profiles[name] = created;
    const resolved = resolveProfile(state.resolved, name);
    if (!resolved) {
      throw new BrowserProfileNotFoundError(`profile "${name}" not found after creation`);
    }
    const capabilities = getBrowserProfileCapabilities(resolved);

    return {
      ok: true,
      profile: name,
      transport: capabilities.usesChromeMcp ? "chrome-mcp" : "cdp",
      cdpPort: capabilities.usesChromeMcp ? null : resolved.cdpPort,
      cdpUrl: capabilities.usesChromeMcp ? null : resolved.cdpUrl,
      userDataDir: resolved.userDataDir ?? null,
      color: resolved.color,
      isRemote: !resolved.cdpIsLoopback,
    };
  };

  const deleteProfile = async (nameRaw: string): Promise<DeleteProfileResult> => {
    const name = nameRaw.trim();
    if (!name) {
      throw new BrowserValidationError("profile name is required");
    }
    if (!isValidProfileName(name)) {
      throw new BrowserValidationError("invalid profile name");
    }

    const state = ctx.state();
    // Taken before the write: once the config no longer has the profile, asking
    // for it is refused, and its browser would be left running.
    const resolved = resolveProfile(state.resolved, name);
    const managed = resolved?.cdpIsLoopback && resolved.driver === "player-one" ? resolved : null;
    const managedCtx = managed ? ctx.forProfile(name) : null;
    let refusal: Error | null = null;
    await mutateConfigFile(
      (config) => {
        refusal = null;
        const fresh = config as PlayerOneConfig;
        const profiles = fresh.browser?.profiles ?? {};
        const defaultProfile = fresh.browser?.defaultProfile ?? state.resolved.defaultProfile;
        if (name === defaultProfile) {
          refusal = new BrowserValidationError(
            `cannot delete the default profile "${name}"; change browser.defaultProfile first`,
          );
          return SKIP_WRITE;
        }
        if (!(name in profiles)) {
          refusal = new BrowserProfileNotFoundError(`profile "${name}" not found`);
          return SKIP_WRITE;
        }
        const { [name]: _removed, ...remainingProfiles } = profiles;
        config.browser = {
          ...fresh.browser,
          profiles: remainingProfiles,
        };
        return true;
      },
      { label: PROFILES_DELETE_WRITER_LABEL },
    );

    if (refusal) {
      throw refusal;
    }

    let deleted = false;
    let leftBehindDir: string | undefined;

    const removeProfile = async (): Promise<void> => {
      if (managed) {
        try {
          await managedCtx?.stopRunningBrowser();
        } catch {
          // ignore
        }

        const userDataDir = resolvePlayerOneUserDataDir(name, managed.userDataDir);
        const profileDir = path.dirname(userDataDir);
        if (fs.existsSync(profileDir)) {
          try {
            await movePathToTrash(profileDir);
            deleted = true;
          } catch (err) {
            leftBehindDir = profileDir;
            log.warn(
              `deleted browser profile "${name}" from config, but could not move its data folder to Trash (${profileDir}): ${String(err)}`,
            );
          }
        }
      }
      delete state.resolved.profiles[name];
      state.profiles.delete(name);
    };
    // One stop from start to end, so a call that waits for it finds the profile gone.
    await (managed ? trackBrowserStop(browserStopKey(managed), removeProfile) : removeProfile());

    return {
      ok: true,
      profile: name,
      deleted,
      ...(leftBehindDir ? { leftBehindDir } : {}),
    };
  };

  return {
    listProfiles,
    createProfile,
    deleteProfile,
  };
}
