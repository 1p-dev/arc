import { createByoOAuthConnectionAdapter, type ByoOAuthConnectionAdapter } from "../byo-oauth/adapter.js";
import type { ByoOAuthAdapterDependencies } from "../byo-oauth/types.js";
import type { CloudDriveReadiness, ConnectionCallerContext } from "../types.js";
import { BOX_DESCRIPTOR } from "./box.js";
import { DROPBOX_DESCRIPTOR } from "./dropbox.js";
import { ONEDRIVE_DESCRIPTOR } from "./onedrive.js";
import { cloudDriveReadiness } from "./readiness.js";
import type { ByoCloudDriveProvider, CloudDriveDescriptor } from "./types.js";

export const CLOUD_DRIVE_DESCRIPTORS: readonly CloudDriveDescriptor[] = [
  DROPBOX_DESCRIPTOR,
  ONEDRIVE_DESCRIPTOR,
  BOX_DESCRIPTOR,
];

export type CloudDriveConnectionAdapter = ByoOAuthConnectionAdapter & {
  provider: ByoCloudDriveProvider;
  driveReadiness(input: { connectionId?: string; caller: ConnectionCallerContext }): Promise<CloudDriveReadiness>;
};

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * A cloud drive the user signs in to with their own app: the generic
 * bring-your-own-client connection, plus the drive readiness the Workspaces
 * tile and the setup chat's verification both read. `connections status` on a
 * connected item carries that verdict as `drive`.
 */
export function createCloudDriveConnectionAdapter(
  descriptor: CloudDriveDescriptor,
  dependencies: ByoOAuthAdapterDependencies,
): CloudDriveConnectionAdapter {
  const base = createByoOAuthConnectionAdapter(descriptor, dependencies);
  const driveReadiness = async (input: { connectionId?: string; caller: ConnectionCallerContext }) =>
    await cloudDriveReadiness(base, descriptor, {
      ...input,
      fetch: dependencies.fetch ?? globalThis.fetch,
      timeoutMs: dependencies.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
    });
  return {
    ...base,
    provider: descriptor.id,
    driveReadiness,
    status: async (input) => {
      const result = await base.status(input);
      const ref = result.connectionRef as { id?: unknown } | undefined;
      if (input.connectionId || result.status !== "connected" || typeof ref?.id !== "string") {
        return result;
      }
      const readiness = await driveReadiness({ connectionId: ref.id, caller: input.caller });
      return { ...result, drive: { status: readiness.status } };
    },
  };
}
