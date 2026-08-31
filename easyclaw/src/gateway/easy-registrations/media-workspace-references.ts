/**
 * The workspace:// media reference module is the gateway's
 * (`easyclaw/src/workspaces/media-references.ts`, plugin-migration chunk 23).
 * What stays here is the one binding `boot/init.ts` makes: the hook installer,
 * reached through the seam, until the gateway registers its own hooks.
 */
import { registerMediaWorkspaceReferenceHooks } from "../../workspaces/media-references.js";

export { registerMediaWorkspaceReferenceHooks };
