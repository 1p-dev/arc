import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { ProviderAccountTest } from "../agents/providers/account-test/contract.js";
import type { RouterAccountRoute } from "../agents/providers/router-provider.types.js";
import type { PlayerOneConfig } from "../config/config.js";

export type GeneratedImageAsset = {
  buffer: Buffer;
  mimeType: string;
  fileName?: string;
  revisedPrompt?: string;
  metadata?: Record<string, unknown>;
};

export type ImageGenerationResolution = "1K" | "2K" | "4K";

export type ImageGenerationSourceImage = {
  buffer: Buffer;
  mimeType: string;
  fileName?: string;
  metadata?: Record<string, unknown>;
};

/**
 * The key and endpoint an image adapter calls with: its provider's connection,
 * as the provider access seam hands it over (agents/providers/provider-access.ts).
 * `baseUrl` is the connection's own endpoint, else the known-providers
 * registry's; an adapter sends the key there and nowhere else.
 */
export type ImageGenerationConnection = {
  apiKey: string;
  baseUrl?: string;
  /** Resolved derived router account route (`a6` -> send `a6/<model>` on the wire). */
  routerAccount?: RouterAccountRoute;
  /** Prefixed wire model id when routed through a virtual account adapter (`aN/<model>`). */
  wireModelId?: string;
  /** Adapter-wrapped fetch that enforces URL/body rewriting and failure trace recording. */
  fetch?: typeof fetch;
};

export type ImageGenerationRequest = {
  provider: string;
  model: string;
  prompt: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  /** A credential store to read in place of the agent's own (the live tests pass one). */
  authStore?: AuthProfileStore;
  /**
   * The provider's connection, which the runtime resolves before it calls an
   * adapter that runs on one (`auth` absent or "connection"). Absent for an
   * adapter on a sign-in or on no credential.
   */
  connection?: ImageGenerationConnection;
  /**
   * The call named the model: an account kept out of making images may serve it. An adapter that picks its own
   * account (a sign-in) passes it to that pick; absent, the list chose the model by itself.
   */
  onPurpose?: boolean;
  /**
   * The operator allowed the model, and the list chose it: an adapter's own account pick takes a kept-out account
   * only if it cannot bill (Frank, 2026-11-16).
   */
  allowed?: boolean;
  timeoutMs?: number;
  count?: number;
  size?: string;
  aspectRatio?: string;
  resolution?: ImageGenerationResolution;
  inputImages?: ImageGenerationSourceImage[];
};

export type ImageGenerationResult = {
  images: GeneratedImageAsset[];
  model?: string;
  metadata?: Record<string, unknown>;
  /**
   * A sentence the caller must read with these images, about something the
   * images themselves do not show: for example that they are test images, or
   * that a requested parameter was accepted but not applied. `image_generate`
   * prints it on its own line of the text the model reads.
   */
  notice?: string;
};

export type ImageGenerationModeCapabilities = {
  maxCount?: number;
  supportsSize?: boolean;
  supportsAspectRatio?: boolean;
  supportsResolution?: boolean;
};

export type ImageGenerationEditCapabilities = ImageGenerationModeCapabilities & {
  enabled: boolean;
  maxInputImages?: number;
};

export type ImageGenerationGeometryCapabilities = {
  sizes?: string[];
  aspectRatios?: string[];
  resolutions?: ImageGenerationResolution[];
};

export type ImageGenerationProviderCapabilities = {
  generate: ImageGenerationModeCapabilities;
  edit: ImageGenerationEditCapabilities;
  geometry?: ImageGenerationGeometryCapabilities;
  /**
   * Per-model geometry overrides, keyed by exact model id. A listed model
   * replaces the provider-wide geometry field-by-field (an override field wins;
   * absent fields fall back to `geometry`). Models not listed use `geometry`
   * unchanged. Use this when one model of a provider accepts a narrower
   * size/resolution set than the rest, so local validation matches what the
   * upstream API will actually accept.
   */
  geometryByModel?: Record<string, ImageGenerationGeometryCapabilities>;
};

/**
 * What an image adapter's calls are authorised with:
 * - `connection` (the default): its provider's API-key connection, which the
 *   runtime resolves through the provider access seam and hands over as
 *   `request.connection`. An environment key, an inline config key or a
 *   configured URL is never used (plan one-provider-connection, phase 5).
 * - `sign-in`: the provider's subscription sign-in (ChatGPT's Codex image
 *   allowance), which the seam never hands out: the adapter reads its sign-in
 *   account itself, as chat dispatch does.
 * - `none`: no credential at all (the test harness).
 */
export type ImageGenerationAuth = "connection" | "sign-in" | "none";

export type ImageGenerationProvider = {
  id: string;
  /** Absent: "connection". */
  auth?: ImageGenerationAuth;
  /**
   * True when this adapter honours `request.connection.wireModelId` and
   * `request.connection.fetch` for virtual-account routing. Absent/false
   * adapters fail closed when a virtual transport is resolved so an unprefixed
   * model id can never reach a router's unpinned pool.
   */
  supportsVirtualTransport?: boolean;
  aliases?: string[];
  label?: string;
  defaultModel?: string;
  models?: string[];
  capabilities: ImageGenerationProviderCapabilities;
  generateImage: (req: ImageGenerationRequest) => Promise<ImageGenerationResult>;
  /**
   * The provider's own test of one account, run by Test on the Accounts page
   * (account-test/contract.ts): a free key check where the API has one, else
   * the cheapest real call of its kind, saying which it ran.
   */
  testAccount?: ProviderAccountTest;
};
