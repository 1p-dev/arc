// Email channel plugin — stub.
//
// Step 1 scaffold only. Real ChannelPlugin wiring lands in step 2 once SMTP
// outbound is implemented. Kept separate from index.ts so the plugin manifest
// can be validated against the gateway before any live code paths exist.
//
// When step 2 lands, this file will:
//   1. Build ResolvedEmailAccount values via `accounts.ts` + `SecretRef` resolution
//      through `openclaw/plugin-sdk/channel-config-helpers`.
//   2. Call `createChatChannelPlugin` from `openclaw/plugin-sdk/core` with base
//      adapters for outbound send, account lifecycle, directory (empty), status.
//   3. Export a `ChannelPlugin` that `index.ts` wraps in `defineChannelPluginEntry`.
//
// Build order and regression coverage are tracked in planning/email-channel/SPEC.md.

export const CHANNEL_ID = "email" as const;

export type EmailChannelStub = {
  channelId: typeof CHANNEL_ID;
  status: "scaffolded";
};

export const emailChannelStub: EmailChannelStub = {
  channelId: CHANNEL_ID,
  status: "scaffolded",
};
