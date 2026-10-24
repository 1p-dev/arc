import type { ByoOAuthProviderDescriptor, ProviderCall } from "../byo-oauth/types.js";
import type { CloudDriveReadinessStatus } from "../types.js";

/** The cloud drives whose sign-in runs through the user's own OAuth app. Google Drive rides Google Workspace instead. */
export type ByoCloudDriveProvider = "dropbox" | "onedrive" | "box";

export type DriveProbe =
  | {
      status: "ready";
      accountEmail?: string;
      /** Non-secret rclone backend options the drive needs (a OneDrive drive ID, a Dropbox team namespace). */
      remoteOptions: Record<string, string>;
    }
  | { status: Exclude<CloudDriveReadinessStatus, "ready" | "choose_account" | "missing_connection"> };

export type CloudDriveDescriptor = ByoOAuthProviderDescriptor & {
  id: ByoCloudDriveProvider;
  /** Read the drive behind a fresh access token: ready with its remote options, or why not. */
  probeDrive(input: ProviderCall): Promise<DriveProbe>;
};
