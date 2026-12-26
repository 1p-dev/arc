import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ProviderAccountTest } from "../agents/providers/account-test/contract.js";

export type MediaUnderstandingKind = "audio.transcription" | "video.description" | "image.description";

export type MediaUnderstandingCapability = "image" | "audio" | "video";

export type MediaAttachment = {
  path?: string;
  url?: string;
  mime?: string;
  index: number;
  alreadyTranscribed?: boolean;
};

export type MediaUnderstandingOutput = {
  kind: MediaUnderstandingKind;
  attachmentIndex: number;
  text: string;
  provider: string;
  model?: string;
};

export type MediaUnderstandingDecisionOutcome = "success" | "skipped" | "disabled" | "no-attachment" | "scope-deny";

export type MediaUnderstandingModelDecision = {
  provider?: string;
  model?: string;
  type: "provider" | "cli";
  outcome: "success" | "skipped" | "failed";
  reason?: string;
};

export type MediaUnderstandingAttachmentDecision = {
  attachmentIndex: number;
  attempts: MediaUnderstandingModelDecision[];
  chosen?: MediaUnderstandingModelDecision;
};

export type MediaUnderstandingDecision = {
  capability: MediaUnderstandingCapability;
  outcome: MediaUnderstandingDecisionOutcome;
  attachments: MediaUnderstandingAttachmentDecision[];
};

export type AudioTranscriptionRequest = {
  buffer: Buffer;
  fileName: string;
  mime?: string;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  model?: string;
  language?: string;
  prompt?: string;
  query?: Record<string, string | number | boolean>;
  timeoutMs: number;
  fetchFn?: typeof fetch;
};

export type AudioTranscriptionResult = {
  text: string;
  model?: string;
};

export type VideoDescriptionRequest = {
  buffer: Buffer;
  fileName: string;
  mime?: string;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  model?: string;
  prompt?: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
};

export type VideoDescriptionResult = {
  text: string;
  model?: string;
};

/** A finished image call: the model as sent, its answer, and the account that served it. */
export type ImageDescriptionCall = {
  model: Model<Api>;
  message: AssistantMessage;
  profileId?: string;
};

export type ImageDescriptionRequest = {
  buffer: Buffer;
  fileName: string;
  mime?: string;
  prompt?: string;
  maxTokens?: number;
  timeoutMs: number;
  profile?: string;
  preferredProfile?: string;
  /**
   * The call named the model: an account kept out of describing images may serve it. Absent: Player One chose the
   * model by itself, and a provider with no account used automatically refuses.
   */
  onPurpose?: boolean;
  /** The operator allowed the model, which the list chose: a kept-out account serves it only if it cannot bill. */
  allowed?: boolean;
  /**
   * Called with a call the model finished, before its text is read, so the caller can count its usage
   * (`agents/media-read-usage.ts`). Handed in, so a provider plugin loads none of the accounting.
   */
  onFinishedCall?: (call: ImageDescriptionCall) => void;
  agentDir: string;
  cfg: import("../config/config.js").PlayerOneConfig;
  model: string;
  provider: string;
};

export type ImagesDescriptionInput = {
  buffer: Buffer;
  fileName: string;
  mime?: string;
};

export type ImagesDescriptionRequest = {
  images: ImagesDescriptionInput[];
  model: string;
  provider: string;
  prompt?: string;
  maxTokens?: number;
  timeoutMs: number;
  profile?: string;
  preferredProfile?: string;
  /** As `ImageDescriptionRequest.onPurpose`. */
  onPurpose?: boolean;
  /** As `ImageDescriptionRequest.allowed`. */
  allowed?: boolean;
  /** As `ImageDescriptionRequest.onFinishedCall`. */
  onFinishedCall?: (call: ImageDescriptionCall) => void;
  agentDir: string;
  cfg: import("../config/config.js").PlayerOneConfig;
};

export type ImageDescriptionResult = {
  text: string;
  model?: string;
};

export type ImagesDescriptionResult = {
  text: string;
  model?: string;
};

export type MediaUnderstandingProvider = {
  id: string;
  capabilities?: MediaUnderstandingCapability[];
  transcribeAudio?: (req: AudioTranscriptionRequest) => Promise<AudioTranscriptionResult>;
  describeVideo?: (req: VideoDescriptionRequest) => Promise<VideoDescriptionResult>;
  describeImage?: (req: ImageDescriptionRequest) => Promise<ImageDescriptionResult>;
  describeImages?: (req: ImagesDescriptionRequest) => Promise<ImagesDescriptionResult>;
  /**
   * The provider's own test of one account, run by Test on the Accounts page
   * (account-test/contract.ts): a free key check where the API has one, else
   * the cheapest real call of its kind, saying which it ran.
   */
  testAccount?: ProviderAccountTest;
};
