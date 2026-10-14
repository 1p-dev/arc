/**
 * Spent signature nonces.
 *
 * The freshness window alone leaves a replay hole as wide as the window, and
 * an in-memory set reopens it on every restart, so this is a table rather than
 * a cache. One responsibility and one statement: record a nonce, say whether
 * it was fresh.
 */

import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { db } from "./rows.js";

/**
 * Record a signature nonce and report whether it was fresh.
 *
 * `INSERT ... ON CONFLICT DO NOTHING` plus the changed-row count makes this one
 * atomic statement, so two concurrent copies of one replayed request cannot
 * both be told they are the first. Expired rows are swept opportunistically:
 * the sweep is a second statement and may lose a race, which is harmless
 * because a surviving row only ever denies a request that is already too old to
 * verify.
 */
export async function consumeA2aNonce(params: {
  keyId: string;
  nonce: string;
  expiresAtMs: number;
  now?: () => number;
}): Promise<boolean> {
  const at = (params.now ?? Date.now)();
  return await runPlayerOneDbWrite(() => {
    const result = db()
      .prepare(
        `INSERT INTO a2a_seen_nonces (key_id, nonce, expires_at) VALUES (?, ?, ?)
         ON CONFLICT (key_id, nonce) DO NOTHING`,
      )
      .run(params.keyId, params.nonce, params.expiresAtMs);
    return Number(result.changes) === 1;
  }).then(async (fresh) => {
    await runPlayerOneDbWrite(() => db().prepare("DELETE FROM a2a_seen_nonces WHERE expires_at <= ?").run(at));
    return fresh;
  });
}
