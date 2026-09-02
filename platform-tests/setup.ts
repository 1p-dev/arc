/**
 * Vitest global setup -- loads .env.test for connection config.
 */
import { config } from "dotenv";
import { resolve } from "path";

config({ path: resolve(import.meta.dirname, ".env.test") });
