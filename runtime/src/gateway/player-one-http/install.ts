import { installPlayerOneHttpRoutes } from "./routes.js";

/**
 * Side-effect module: registers Player One's HTTP surface as core routes
 * (plugin-migration chunk 23, ruling R1; the register-core-hooks pattern).
 * `server.impl.ts` imports it; nothing on a seam graph names it, so the
 * surface's cone stays out of every seam budget.
 */
installPlayerOneHttpRoutes();
