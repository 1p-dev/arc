/**
 * SharePoint upload utilities for MS Teams file sending.
 *
 * In group chats and channels a file reaches Teams as a SharePoint item shared
 * with the conversation and shown as a native file card. This module uploads
 * the item, scopes the sharing link, and reads the properties the card needs.
 *
 * A bot's Graph token is app-only, so the signed-in user's OneDrive
 * (`/me/drive`) is never available to it: a group or channel file needs the
 * configured SharePoint site (`channels.msteams.sharePointSiteId`).
 */

import { createHash } from "node:crypto";
import type { MSTeamsAccessTokenProvider } from "./attachments/types.js";

const GRAPH_ROOT = "https://graph.microsoft.com/v1.0";
const GRAPH_BETA = "https://graph.microsoft.com/beta";
const GRAPH_SCOPE = "https://graph.microsoft.com";

export interface OneDriveUploadResult {
  id: string;
  webUrl: string;
  name: string;
}

function parseUploadedDriveItem(
  data: { id?: string; webUrl?: string; name?: string },
  label: "OneDrive" | "SharePoint",
): OneDriveUploadResult {
  if (!data.id || !data.webUrl || !data.name) {
    throw new Error(`${label} upload response missing required fields`);
  }

  return {
    id: data.id,
    webUrl: data.webUrl,
    name: data.name,
  };
}

async function uploadDriveItem(params: {
  buffer: Buffer;
  filename: string;
  contentType?: string;
  tokenProvider: MSTeamsAccessTokenProvider;
  fetchFn?: typeof fetch;
  url: string;
  label: "OneDrive" | "SharePoint";
}): Promise<OneDriveUploadResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const token = await params.tokenProvider.getAccessToken(GRAPH_SCOPE);

  const res = await fetchFn(params.url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": params.contentType ?? "application/octet-stream",
    },
    body: new Uint8Array(params.buffer),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${params.label} upload failed: ${res.status} ${res.statusText} - ${body}`);
  }

  return parseUploadedDriveItem((await res.json()) as { id?: string; webUrl?: string; name?: string }, params.label);
}

export interface OneDriveSharingLink {
  webUrl: string;
}

/**
 * A file that was not delivered to Teams, with the reason in words the agent
 * can act on or pass on. Thrown before anything is shared.
 */
export class MSTeamsFileNotSentError extends Error {
  readonly fileName: string;
  constructor(fileName: string, reason: string) {
    super(`The file "${fileName}" was not sent to Teams: ${reason}`);
    this.name = "MSTeamsFileNotSentError";
    this.fileName = fileName;
  }
}

/**
 * The folder one conversation's uploads go to: a digest of the conversation
 * id, so two chats never share a folder and the id's own characters never
 * reach the drive path.
 */
export function resolveMSTeamsUploadFolder(conversationId: string): string {
  return createHash("sha256").update(conversationId).digest("hex").slice(0, 24);
}

/**
 * The file's own name as a single drive path segment: no folders, none of the
 * characters SharePoint refuses, no leading or trailing dots or spaces.
 */
export function sanitizeMSTeamsUploadFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what is stripped
  const cleaned = base.replace(/[\u0000-\u001f"*:<>?|#%]/g, "_").replace(/^[\s.]+|[\s.]+$/g, "");
  return cleaned || "file";
}

// ============================================================================
// SharePoint upload functions for group chats and channels
// ============================================================================

/**
 * Upload a file to a SharePoint site.
 * This is used for group chats and channels where /me/drive doesn't work for bots.
 *
 * @param params.siteId - SharePoint site ID (e.g., "contoso.sharepoint.com,guid1,guid2")
 */
export async function uploadToSharePoint(params: {
  buffer: Buffer;
  filename: string;
  contentType?: string;
  tokenProvider: MSTeamsAccessTokenProvider;
  siteId: string;
  /** The Teams conversation the file is for; its uploads get their own folder. */
  conversationId: string;
  fetchFn?: typeof fetch;
}): Promise<OneDriveUploadResult> {
  // One folder per conversation, and `rename` on a clash: an upload never
  // replaces an earlier file, so a link already posted keeps serving the file
  // it was posted with (a fixed path let a same-named file from another chat
  // replace it).
  const folder = resolveMSTeamsUploadFolder(params.conversationId);
  const name = encodeURIComponent(sanitizeMSTeamsUploadFilename(params.filename));
  const uploadPath = `/PlayerOneShared/${folder}/${name}`;
  return await uploadDriveItem({
    ...params,
    url: `${GRAPH_ROOT}/sites/${params.siteId}/drive/root:${uploadPath}:/content?@microsoft.graph.conflictBehavior=rename`,
    label: "SharePoint",
  });
}

export interface ChatMember {
  aadObjectId: string;
  displayName?: string;
}

/**
 * Properties needed for native Teams file card attachments.
 * The eTag is used as the attachment ID and webDavUrl as the contentUrl.
 */
export interface DriveItemProperties {
  /** The eTag of the driveItem (used as attachment ID) */
  eTag: string;
  /** The WebDAV URL of the driveItem (used as contentUrl for reference attachment) */
  webDavUrl: string;
  /** The filename */
  name: string;
}

/**
 * Get driveItem properties needed for native Teams file card attachments.
 * This fetches the eTag and webDavUrl which are required for "reference" type attachments.
 *
 * @param params.siteId - SharePoint site ID
 * @param params.itemId - The driveItem ID (returned from upload)
 */
export async function getDriveItemProperties(params: {
  siteId: string;
  itemId: string;
  tokenProvider: MSTeamsAccessTokenProvider;
  fetchFn?: typeof fetch;
}): Promise<DriveItemProperties> {
  const fetchFn = params.fetchFn ?? fetch;
  const token = await params.tokenProvider.getAccessToken(GRAPH_SCOPE);

  const res = await fetchFn(
    `${GRAPH_ROOT}/sites/${params.siteId}/drive/items/${params.itemId}?$select=eTag,webDavUrl,name`,
    { headers: { Authorization: `Bearer ${token}` } },
  );

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Get driveItem properties failed: ${res.status} ${res.statusText} - ${body}`);
  }

  const data = (await res.json()) as {
    eTag?: string;
    webDavUrl?: string;
    name?: string;
  };

  if (!data.eTag || !data.webDavUrl || !data.name) {
    throw new Error("DriveItem response missing required properties (eTag, webDavUrl, or name)");
  }

  return {
    eTag: data.eTag,
    webDavUrl: data.webDavUrl,
    name: data.name,
  };
}

/**
 * Resolve the Graph API-native chat ID from a Bot Framework conversation ID.
 *
 * Bot Framework personal DM conversation IDs use formats like `a:1xxx@unq.gbl.spaces`
 * or `8:orgid:xxx` that the Graph API does not accept. Graph API requires the
 * `19:xxx@thread.tacv2` or `19:xxx@unq.gbl.spaces` format.
 *
 * This function looks up the matching Graph chat by querying the bot's chats filtered
 * by the target user's AAD object ID.
 *
 * Returns the Graph chat ID if found, or null if resolution fails.
 */
export async function resolveGraphChatId(params: {
  /** Bot Framework conversation ID (may be in non-Graph format for personal DMs) */
  botFrameworkConversationId: string;
  /** AAD object ID of the user in the conversation (used for filtering chats) */
  userAadObjectId?: string;
  tokenProvider: MSTeamsAccessTokenProvider;
  fetchFn?: typeof fetch;
}): Promise<string | null> {
  const { botFrameworkConversationId, userAadObjectId, tokenProvider } = params;
  const fetchFn = params.fetchFn ?? fetch;

  // If the conversation ID already looks like a valid Graph chat ID, return it directly.
  // Graph chat IDs start with "19:" — Bot Framework group chat IDs already use this format.
  if (botFrameworkConversationId.startsWith("19:")) {
    return botFrameworkConversationId;
  }

  // For personal DMs with non-Graph conversation IDs (e.g. `a:1xxx` or `8:orgid:xxx`),
  // query the bot's chats to find the matching one.
  const token = await tokenProvider.getAccessToken(GRAPH_SCOPE);

  // Build filter: if we have the user's AAD object ID, narrow the search to 1:1 chats
  // with that member. Otherwise, fall back to listing all 1:1 chats.
  let path: string;
  if (userAadObjectId) {
    const encoded = encodeURIComponent(
      `chatType eq 'oneOnOne' and members/any(m:m/microsoft.graph.aadUserConversationMember/userId eq '${userAadObjectId}')`,
    );
    path = `/me/chats?$filter=${encoded}&$select=id`;
  } else {
    // Fallback: list all 1:1 chats when no user ID is available.
    // Only safe when the bot has exactly one 1:1 chat; returns null otherwise to
    // avoid sending to the wrong person's chat.
    path = `/me/chats?$filter=${encodeURIComponent("chatType eq 'oneOnOne'")}&$select=id`;
  }

  const res = await fetchFn(`${GRAPH_ROOT}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    return null;
  }

  const data = (await res.json()) as {
    value?: Array<{ id?: string }>;
  };

  const chats = data.value ?? [];

  // When filtered by userAadObjectId, any non-empty result is the right 1:1 chat.
  if (userAadObjectId && chats.length > 0 && chats[0]?.id) {
    return chats[0].id;
  }

  // Without a user ID we can only be certain when exactly one chat is returned;
  // multiple results would be ambiguous and could route to the wrong person.
  if (!userAadObjectId && chats.length === 1 && chats[0]?.id) {
    return chats[0].id;
  }

  return null;
}

/**
 * Get members of a Teams chat for per-user sharing.
 * Used to create sharing links scoped to only the chat participants.
 */
export async function getChatMembers(params: {
  chatId: string;
  tokenProvider: MSTeamsAccessTokenProvider;
  fetchFn?: typeof fetch;
}): Promise<ChatMember[]> {
  const fetchFn = params.fetchFn ?? fetch;
  const token = await params.tokenProvider.getAccessToken(GRAPH_SCOPE);

  const res = await fetchFn(`${GRAPH_ROOT}/chats/${params.chatId}/members`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Get chat members failed: ${res.status} ${res.statusText} - ${body}`);
  }

  const data = (await res.json()) as {
    value?: Array<{
      userId?: string;
      displayName?: string;
    }>;
  };

  return (data.value ?? [])
    .map((m) => ({
      aadObjectId: m.userId ?? "",
      displayName: m.displayName,
    }))
    .filter((m) => m.aadObjectId);
}

/**
 * Create a sharing link for a SharePoint drive item.
 * For organization scope (default), uses v1.0 API.
 * For per-user scope, uses beta API with recipients.
 */
export async function createSharePointSharingLink(params: {
  siteId: string;
  itemId: string;
  tokenProvider: MSTeamsAccessTokenProvider;
  /** Sharing scope: "organization" (default) or "users" (per-user with recipients) */
  scope?: "organization" | "users";
  /** Required when scope is "users": AAD object IDs of recipients */
  recipientObjectIds?: string[];
  fetchFn?: typeof fetch;
}): Promise<OneDriveSharingLink> {
  const fetchFn = params.fetchFn ?? fetch;
  const token = await params.tokenProvider.getAccessToken(GRAPH_SCOPE);
  const scope = params.scope ?? "organization";

  // Per-user sharing requires beta API
  const apiRoot = scope === "users" ? GRAPH_BETA : GRAPH_ROOT;

  const body: Record<string, unknown> = {
    type: "view",
    scope: scope === "users" ? "users" : "organization",
  };

  // Add recipients for per-user sharing
  if (scope === "users" && params.recipientObjectIds?.length) {
    body.recipients = params.recipientObjectIds.map((id) => ({ objectId: id }));
  }

  const res = await fetchFn(`${apiRoot}/sites/${params.siteId}/drive/items/${params.itemId}/createLink`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const respBody = await res.text().catch(() => "");
    throw new Error(`Create SharePoint sharing link failed: ${res.status} ${res.statusText} - ${respBody}`);
  }

  const data = (await res.json()) as {
    link?: { webUrl?: string };
  };

  if (!data.link?.webUrl) {
    throw new Error("Create SharePoint sharing link response missing webUrl");
  }

  return {
    webUrl: data.link.webUrl,
  };
}

/**
 * Upload a file to SharePoint and create a sharing link.
 *
 * In a group chat the link is limited to the chat's members. When the members
 * cannot be read the file is not uploaded at all: it is never shared with the
 * whole organisation in their place. A channel's link is organisation-wide.
 *
 * @param params.siteId - SharePoint site ID
 * @param params.conversationId - The Teams conversation the file is for
 * @param params.chatId - Graph chat ID for per-user sharing (group chats)
 * @param params.usePerUserSharing - Limit the link to the chat's members (requires beta API + member read permission)
 */
export async function uploadAndShareSharePoint(params: {
  buffer: Buffer;
  filename: string;
  contentType?: string;
  tokenProvider: MSTeamsAccessTokenProvider;
  siteId: string;
  conversationId: string;
  chatId?: string;
  usePerUserSharing?: boolean;
  fetchFn?: typeof fetch;
}): Promise<{
  itemId: string;
  webUrl: string;
  shareUrl: string;
  name: string;
}> {
  // 1. Who the link is for, before anything is uploaded.
  let scope: "organization" | "users" = "organization";
  let recipientObjectIds: string[] | undefined;
  if (params.usePerUserSharing) {
    const notScoped = (detail: string) =>
      new MSTeamsFileNotSentError(
        params.filename,
        `a file in a group chat is shared with the chat's members only, and Teams did not give the member list (${detail}). The Teams app needs the ChatMember.Read.All application permission. The file was not shared more widely instead.`,
      );
    if (!params.chatId) {
      throw notScoped("no chat id for this conversation");
    }
    let members: ChatMember[];
    try {
      members = await getChatMembers({
        chatId: params.chatId,
        tokenProvider: params.tokenProvider,
        fetchFn: params.fetchFn,
      });
    } catch (err) {
      throw notScoped(err instanceof Error ? err.message : String(err));
    }
    if (members.length === 0) {
      throw notScoped("the list was empty");
    }
    scope = "users";
    recipientObjectIds = members.map((m) => m.aadObjectId);
  }

  // 2. Upload the file to SharePoint.
  const uploaded = await uploadToSharePoint({
    buffer: params.buffer,
    filename: params.filename,
    contentType: params.contentType,
    tokenProvider: params.tokenProvider,
    siteId: params.siteId,
    conversationId: params.conversationId,
    fetchFn: params.fetchFn,
  });

  // 3. Create the sharing link.
  const shareLink = await createSharePointSharingLink({
    siteId: params.siteId,
    itemId: uploaded.id,
    tokenProvider: params.tokenProvider,
    scope,
    recipientObjectIds,
    fetchFn: params.fetchFn,
  });

  return {
    itemId: uploaded.id,
    webUrl: uploaded.webUrl,
    shareUrl: shareLink.webUrl,
    name: uploaded.name,
  };
}

/**
 * A file for a group chat or channel, uploaded and shared, as the properties
 * of the native file card that shows it. The one path both the reply
 * dispatcher and the message tool take.
 */
export async function uploadMSTeamsConversationFile(params: {
  buffer: Buffer;
  filename: string;
  contentType?: string;
  tokenProvider?: MSTeamsAccessTokenProvider;
  siteId?: string;
  conversationId: string;
  /** Lower-cased Teams conversation type: "groupchat" or "channel". */
  conversationType: string;
  chatId?: string;
  fetchFn?: typeof fetch;
}): Promise<DriveItemProperties> {
  if (!params.siteId || !params.tokenProvider) {
    throw new MSTeamsFileNotSentError(
      params.filename,
      "files for a Teams group chat or channel go through SharePoint, and no SharePoint site is set. Set channels.msteams.sharePointSiteId to the site's ID.",
    );
  }
  const uploaded = await uploadAndShareSharePoint({
    buffer: params.buffer,
    filename: params.filename,
    contentType: params.contentType,
    tokenProvider: params.tokenProvider,
    siteId: params.siteId,
    conversationId: params.conversationId,
    chatId: params.chatId,
    usePerUserSharing: params.conversationType === "groupchat",
    fetchFn: params.fetchFn,
  });
  return await getDriveItemProperties({
    siteId: params.siteId,
    itemId: uploaded.itemId,
    tokenProvider: params.tokenProvider,
    fetchFn: params.fetchFn,
  });
}
