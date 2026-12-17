/**
 * When a Vault access request may be approved or denied where it shows (the chat's Vault card, an Inbox row), rather
 * than in the Vault: it is still waiting, it asks to allow (not to record a deny), and its item is not a browser
 * site, whose sign-in is reviewed in the Vault. One rule for both places.
 */
export function canDecideVaultInline(params: {
  waiting: boolean;
  effect: string | null | undefined;
  itemKind: string | null | undefined;
}): boolean {
  return params.waiting && params.effect === "allow" && params.itemKind !== "browser-site";
}
