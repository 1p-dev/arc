import { useEffect } from "react";

import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/** The RPC that tells the gateway which language this browser uses. */
const LANGUAGE_HINT_METHOD = "contacts.operator.languageHint.set";

/** The browser's preferred language tag (`en-GB`), or undefined. */
export function browserLanguage(): string | undefined {
  if (typeof navigator === "undefined") return undefined;
  const tag = navigator.languages?.[0] ?? navigator.language;
  return typeof tag === "string" && tag.trim() ? tag.trim() : undefined;
}

/**
 * Tells the gateway, once per connection, which language this browser uses.
 *
 * The operator's voice notes are transcribed in the language on their card;
 * while the card has none, the browser's language is the HINT the transcriber
 * gets instead of guessing (operator, 2026-09-26: a short note came out as
 * Icelandic). The gateway keeps the primary subtag (`en-GB` -> `en`) and never
 * writes it to the card. Sent again on a reconnect, because the gateway that
 * answers may have restarted. Renders nothing; mounted once, beside the
 * timezone hint.
 */
export function BrowserLanguageHint(): null {
  const gateway = useGateway();
  const { status } = useGatewayStatus();

  useEffect(() => {
    if (status !== "connected") return;
    const language = browserLanguage();
    if (!language) return;
    // A hint: an older runtime without the method, or a refusal, changes nothing here.
    Promise.resolve()
      .then(() => gateway.request(LANGUAGE_HINT_METHOD, { language }))
      .then((res) => {
        if (res && !res.ok) console.warn("[language-hint] the gateway did not take this browser's language", language, res.error);
      })
      .catch(() => undefined);
  }, [gateway, status]);

  return null;
}
