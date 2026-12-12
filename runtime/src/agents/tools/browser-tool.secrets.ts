/**
 * Which fields of a page hold a secret, asked of the browser the call goes to,
 * and the snapshot with their values masked.
 *
 * The AI snapshot prints a field's value and says nothing about its kind, so a
 * snapshot handed to a model, or to the agent that called the tool, would
 * carry a prefilled password in clear. The person's own browser masks its own
 * (the extension prints `[masked]`); every other browser is asked: the managed
 * one by `POST /secret-fields`, a headless node host and a relayed browser
 * through the proxy. The pure half is browser/secret-fields.ts.
 */

import { browserSecretFields } from "../../browser/client-actions-core.js";
import { type SecretFieldProbe, type SecretFieldVerdict } from "../../browser/secret-fields.js";
import type { SnapshotPlace } from "./browser-tool.locate.js";

export type SecretProbePlace = {
  baseUrl?: string;
  profile?: string;
  proxyRequest: SnapshotPlace["proxyRequest"];
  /** The tab, when the caller does not name one per question. */
  targetId?: () => string | undefined;
  /** Whether the browser behind the proxy masks secret fields in its own snapshot (the person's, through the extension). */
  maskedByExtension?: () => boolean | Promise<boolean>;
};

export function createSecretProbe(
  place: SecretProbePlace,
  fetchSecretFields: typeof browserSecretFields = browserSecretFields,
): SecretFieldProbe {
  return async (refs, tab, texts) => {
    const targetId = tab ?? place.targetId?.();
    const hasTexts = Boolean(texts && Object.keys(texts).length > 0);
    const { proxyRequest } = place;
    if (!proxyRequest) {
      const answer = await fetchSecretFields(place.baseUrl, {
        refs,
        targetId,
        profile: place.profile,
        ...(hasTexts ? { texts } : {}),
      });
      return hasTexts && answer.details ? answer.details : answer.isSecret;
    }
    if ((await place.maskedByExtension?.()) === true) {
      return null;
    }
    const answer = (await proxyRequest({
      method: "POST",
      path: "/secret-fields",
      profile: place.profile,
      body: { refs, targetId, ...(hasTexts ? { texts } : {}) },
      // Not an escalation to the relay: a browser that serves no such route answers, and the snapshot is masked
      // whole. Attaching to a person's browser just to ask this would be worse than the leak it prevents.
      holdToProxy: true,
    })) as { isSecret?: Record<string, boolean | null>; details?: Record<string, SecretFieldVerdict> };
    if (hasTexts && answer.details) {
      return answer.details;
    }
    if (!answer.isSecret) {
      throw new Error("the browser did not say which fields hold a secret");
    }
    return answer.isSecret;
  };
}
