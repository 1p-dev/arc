import type { LogLevel } from "../../logging/levels.js";

/** Structured logger surface injected into runtime-backed plugin helpers. */
export type RuntimeLogger = {
  debug?: (message: string, meta?: Record<string, unknown>) => void;
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>) => void;
};

/** Core runtime helpers exposed to trusted native plugins. */
export type PluginRuntimeCore = {
  version: string;
  readonly process: {
    /** True only while this Node.js process owns an active runtime lifecycle. */
    readonly isGateway: boolean;
  };
  config: {
    loadConfig: typeof import("../../config/config.js").loadConfig;
    writeConfigFile: typeof import("../../config/config.js").writeConfigFile;
  };
  agent: {
    /**
     * The instance's default model, read when called: the Model Router's
     * answer for a run with no context. Undefined with no provider connected;
     * there is no model written in code to stand in for it.
     */
    resolveDefaultModelRef: (
      cfg: import("../../config/config.js").PlayerOneConfig,
    ) => import("../../agents/model-selection.js").ModelRef | undefined;
    /**
     * After a run on the default model failed: the model to ask once more when the connection refused the first, in
     * the same pool. Undefined for any other failure, and for a model anyone chose.
     */
    defaultModelAfterRefusal: (
      params: Parameters<typeof import("../../agents/model-refusal.js").defaultModelAfterRefusal>[0],
    ) => Promise<import("../../agents/model-selection.js").ModelRef | undefined>;
    resolveAgentDir: typeof import("../../agents/agent-scope.js").resolveAgentDir;
    resolveAgentWorkspaceDir: typeof import("../../agents/agent-scope.js").resolveAgentWorkspaceDir;
    resolveAgentIdentity: typeof import("../../agents/identity.js").resolveAgentIdentity;
    /** The agent's name: its contact card's (an agent's identity no longer carries one). */
    resolveAgentName: (cfg: import("../../config/config.js").PlayerOneConfig, agentId: string) => string;
    resolveThinkingDefault: typeof import("../../agents/model-selection.js").resolveThinkingDefault;
    runEmbeddedPiAgent: typeof import("../../agents/pi-embedded.js").runEmbeddedPiAgent;
    resolveAgentTimeoutMs: typeof import("../../agents/timeout.js").resolveAgentTimeoutMs;
    ensureAgentWorkspace: typeof import("../../agents/workspace.js").ensureAgentWorkspace;
    session: {
      resolveStorePath: typeof import("../../config/sessions.js").resolveStorePath;
      loadSessionStore: typeof import("../../config/sessions.js").loadSessionStore;
      saveSessionStore: typeof import("../../config/sessions.js").saveSessionStore;
      getSessionEntry: typeof import("../../config/sessions.js").getSessionEntry;
      upsertSessionStoreEntry: typeof import("../../config/sessions.js").upsertSessionStoreEntry;
      resolveSessionFilePath: typeof import("../../config/sessions.js").resolveSessionFilePath;
      tellOperatorChatIsDamaged?: typeof import("../../sessions/damaged-chat-notice.js").tellOperatorChatIsDamaged;
    };
  };
  system: {
    enqueueSystemEvent: typeof import("../../infra/system-events.js").enqueueSystemEvent;
    requestSentryNow: typeof import("../../infra/sentry-wake.js").requestSentryNow;
    runCommandWithTimeout: typeof import("../../process/exec.js").runCommandWithTimeout;
    formatNativeDependencyHint: typeof import("./native-deps.js").formatNativeDependencyHint;
  };
  media: {
    loadWebMedia: typeof import("../../media/web-media.js").loadWebMedia;
    detectMime: typeof import("../../media/mime.js").detectMime;
    mediaKindFromMime: typeof import("../../media/constants.js").mediaKindFromMime;
    isVoiceCompatibleAudio: typeof import("../../media/audio.js").isVoiceCompatibleAudio;
    getImageMetadata: typeof import("../../media/image-ops.js").getImageMetadata;
    resizeToJpeg: typeof import("../../media/image-ops.js").resizeToJpeg;
  };
  tts: {
    textToSpeech: typeof import("../../tts/runtime.js").textToSpeech;
    textToSpeechTelephony: typeof import("../../tts/runtime.js").textToSpeechTelephony;
    listVoices: typeof import("../../tts/runtime.js").listSpeechVoices;
  };
  mediaUnderstanding: {
    runFile: typeof import("../../media-understanding/runtime.js").runMediaUnderstandingFile;
    describeImageFile: typeof import("../../media-understanding/runtime.js").describeImageFile;
    describeImageFileWithModel: typeof import("../../media-understanding/runtime.js").describeImageFileWithModel;
    describeVideoFile: typeof import("../../media-understanding/runtime.js").describeVideoFile;
    transcribeAudioFile: typeof import("../../media-understanding/runtime.js").transcribeAudioFile;
  };
  imageGeneration: {
    generate: typeof import("../../image-generation/runtime.js").generateImage;
    listProviders: typeof import("../../image-generation/runtime.js").listRuntimeImageGenerationProviders;
  };
  webSearch: {
    listProviders: typeof import("../../web-search/runtime.js").listWebSearchProviders;
    search: typeof import("../../web-search/runtime.js").runWebSearch;
  };
  stt: {
    transcribeAudioFile: typeof import("../../media-understanding/transcribe-audio.js").transcribeAudioFile;
  };
  events: {
    onAgentEvent: typeof import("../../infra/agent-events.js").onAgentEvent;
    onSessionTranscriptUpdate: typeof import("../../sessions/transcript-events.js").onSessionTranscriptUpdate;
  };
  logging: {
    shouldLogVerbose: typeof import("../../globals.js").shouldLogVerbose;
    readRecentLines: typeof import("../../logging/recent-log-lines.js").readRecentLogLines;
    getChildLogger: (bindings?: Record<string, unknown>, opts?: { level?: LogLevel }) => RuntimeLogger;
  };
  state: {
    resolveStateDir: typeof import("../../config/paths.js").resolveStateDir;
  };
  modelAuth: {
    /** Resolve auth for a model. Only provider/model and optional cfg are used. */
    getApiKeyForModel: (params: {
      model: import("@earendil-works/pi-ai").Model<import("@earendil-works/pi-ai").Api>;
      cfg?: import("../../config/config.js").PlayerOneConfig;
    }) => Promise<import("../../agents/model-auth.js").ResolvedProviderAuth>;
    /** Resolve auth for a provider by name. Only provider and optional cfg are used. */
    resolveApiKeyForProvider: (params: {
      provider: string;
      cfg?: import("../../config/config.js").PlayerOneConfig;
    }) => Promise<import("../../agents/model-auth.js").ResolvedProviderAuth>;
  };
};
