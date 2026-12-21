// The optional bundled add-ons (`canon/optional-addons.json`) are absent from the public tree. A test file that
// imports one still typechecks there: TypeScript falls back to these declarations only when the real file is
// missing, so a full tree keeps the add-on's own types. One pattern per file the tests import (a pattern takes one `*`).
declare module "*/anthropic-subscription/account-identity.js";
declare module "*/anthropic-subscription/index.js";
declare module "*/anthropic-subscription/messages-forward.js";
declare module "*/anthropic-subscription/oauth-wire.js";
declare module "*/anthropic-subscription/placement-profile.js";
declare module "*/anthropic-subscription/subscription-stream.js";
declare module "*/player-one-provider/index.js";
declare module "*/player-one-provider/refusal.js";
declare module "*/player-one-provider/usage.js";
declare module "*/player-one-trial/index.js";
declare module "*/player-one-trial/refusal.js";
