/**
 * The label of the account a reconnect started from (#485), when it is an account of the provider being connected:
 * `cliproxy:providers-1p-dev` gives "providers-1p-dev" for cliproxy. A key or token saved on a reconnect goes back
 * onto that account, so the account keeps its id and no second `<provider>:default` appears beside it.
 */
export function reconnectProfileLabel(profileId: string | undefined, providerId: string): string | undefined {
  if (!profileId) return undefined;
  const prefix = `${providerId.toLowerCase()}:`;
  if (!profileId.toLowerCase().startsWith(prefix)) return undefined;
  const label = profileId.slice(prefix.length);
  return label.length > 0 ? label : undefined;
}
