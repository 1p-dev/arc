export type MSTeamsAttachmentLike = {
  contentType?: string | null;
  contentUrl?: string | null;
  name?: string | null;
  thumbnailUrl?: string | null;
  content?: unknown;
};

export type MSTeamsAccessTokenProvider = {
  getAccessToken: (scope: string) => Promise<string>;
};

export type MSTeamsInboundMedia = {
  path: string;
  contentType?: string;
  placeholder: string;
  /** The file's name as the sender's app gave it, when it gave one. */
  fileName?: string;
};

/**
 * A file on the message that could not be brought in, and why. Same shape as
 * the core's `InboundMediaNotReceived` (`MsgContext.MediaNotReceived`).
 */
export type MSTeamsMediaNotReceived = {
  fileName?: string;
  reason: "too-large" | "unavailable";
  limitBytes?: number;
};

export type MSTeamsHtmlAttachmentSummary = {
  htmlAttachments: number;
  imgTags: number;
  dataImages: number;
  cidImages: number;
  srcHosts: string[];
  attachmentTags: number;
  attachmentIds: string[];
};

export type MSTeamsGraphMediaResult = {
  media: MSTeamsInboundMedia[];
  hostedCount?: number;
  attachmentCount?: number;
  hostedStatus?: number;
  attachmentStatus?: number;
  messageUrl?: string;
  tokenError?: boolean;
};
