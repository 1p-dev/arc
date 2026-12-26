import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { RouterReplaceChatsText } from "@/components/setup/RouterReplaceChatsText";
import { shortRouterAddress, type RouterReplaceConfirmFacts } from "@/lib/routerReplaceConfirm";

/**
 * One-time confirmation shown before adding a second CLIProxyAPI connection when one already exists (T-1212).
 * Shown before any new key is captured into the Vault: choosing Keep makes zero writes; choosing Replace
 * proceeds with the existing connection's fingerprint so `providers.connect` replaces it cleanly.
 */
export function RouterReplaceConfirm({
  facts,
  onKeep,
  onReplace,
}: {
  facts: RouterReplaceConfirmFacts;
  onKeep: () => void;
  onReplace: () => void;
}) {
  const routerAddress = shortRouterAddress(facts.existingBaseUrl) ?? facts.existingBaseUrl ?? "No address set";
  const keyDisplay = facts.keyLastChars ? `${facts.keyLabel} (${facts.keyLastChars})` : facts.keyLabel;
  const syncedText =
    facts.syncedAccountCount === 1
      ? "1 synced account"
      : facts.syncedAccountCount > 1
        ? `${facts.syncedAccountCount} synced accounts`
        : undefined;
  const poolsText = facts.poolNames.length > 0 ? facts.poolNames.join(", ") : undefined;

  return (
    <div className="max-w-xl space-y-5" data-router-replace-confirm>
      <div className="space-y-1.5">
        <h3 className="text-base font-semibold text-foreground">
          Replace existing CLIProxyAPI connection?
        </h3>
        <p className="text-sm leading-relaxed text-muted-foreground">
          This install keeps one CLIProxyAPI connection. Adding another replaces the one currently connected.
        </p>
      </div>

      <dl className="space-y-2 rounded-xl border border-border bg-card p-4 text-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">Connected router</dt>
          <dd className="font-mono text-xs text-foreground" data-router-replace-address>
            {routerAddress}
          </dd>
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">Client key</dt>
          <dd className="font-medium text-foreground" data-router-replace-key>
            {keyDisplay}
          </dd>
        </div>
        {syncedText ? (
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <dt className="text-muted-foreground">Synced accounts</dt>
            <dd className="text-foreground" data-router-replace-accounts>
              {syncedText}
            </dd>
          </div>
        ) : null}
        {poolsText ? (
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <dt className="text-muted-foreground">Account pools</dt>
            <dd className="text-foreground" data-router-replace-pools>
              {poolsText}
            </dd>
          </div>
        ) : null}
      </dl>

      <Notice tone="warning" accent data-router-replace-loss>
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-warn))]" aria-hidden="true" />
          <div className="space-y-1.5">
            <NoticeText>
              Replacing this connection loses its places and billing settings. Chats set to this router's accounts will
              run on the new router's accounts with the same names, so a different account may pay.
            </NoticeText>
            <RouterReplaceChatsText chats={facts.chats} />
            {facts.managementKeyLinked ? (
              <NoticeText>
                Moving to a different router address also unlinks its management key.
              </NoticeText>
            ) : null}
          </div>
        </div>
      </Notice>

      <p className="text-sm leading-relaxed text-muted-foreground" data-router-replace-rotation-hint>
        {facts.isMintedKey ? (
          <>
            To rotate the client key on the same router without losing places, order, or billing, keep the same router
            address, use <strong className="font-medium text-foreground">Rotate client key</strong> in Router Settings,
            or run{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
              providers connect_router (rotate: true)
            </code>
            .
          </>
        ) : (
          <>
            To rotate the client key on the same router without losing places, order, or billing, enter the same router
            address or use <strong className="font-medium text-foreground">Change key</strong> in Router Settings.
          </>
        )}
      </p>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
        <Button
          type="button"
          variant="outline"
          onClick={onKeep}
          data-router-replace-keep
          className="w-full sm:w-auto [@media(pointer:coarse)]:min-h-11"
        >
          Keep existing
        </Button>
        <Button
          type="button"
          variant="destructive"
          onClick={onReplace}
          data-router-replace-proceed
          className="w-full sm:w-auto [@media(pointer:coarse)]:min-h-11"
        >
          Replace connection
        </Button>
      </div>
    </div>
  );
}
