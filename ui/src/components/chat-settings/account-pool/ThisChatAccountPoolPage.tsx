import { Loader2 } from "lucide-react";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import { usePoolPick } from "@/components/pools/usePoolPick";
import { useSessionPools } from "@/components/pools/useSessionPools";
import { useAccountPools } from "@/gateway/accountPools";
import { useGateway } from "@/gateway/hooks";
import { isActivePoolUnreadable, type PoolFallback } from "@/gateway/poolContext";
import { readChatPoolNow } from "@/gateway/readChatPoolNow";
import { useSessionIndexRead } from "@/gateway/sessionIndexReadCache";
import { DAMAGED_CHAT_TITLE } from "@/lib/damaged-chat";
import { useChatHarness } from "@/lib/harness-chat";
import type { ChatSettingsPageProps } from "../contract";

/** The ladder the runtime follows, first to last, so the page says why a pool is in force. */
const PRECEDENCE =
  "Your pick, for this chat or passed down from the chat that started it → Inherited pool, if this project allows it → Agent's pool, if this project allows it → Project's pool → Default Pool.";

/**
 * This chat › Account pool: which pool's accounts run this chat (Frank, 8 Dec 2026). The same chooser as the composer's
 * chip, drawn inline, with the switch for whether helpers the chat starts run on its pool too. A pick writes at once,
 * through the same pick as the chip: outside the project's allowed pools it asks first. A read-only chat shows its
 * pool and changes nothing. In an ordinary agent's chat on a coding harness it offers only pools that allow that
 * harness. The runtime follows the same ladder there, down to the Default Pool.
 */
export default function ThisChatAccountPoolPage({ sessionKey, readOnly }: ChatSettingsPageProps) {
  const { pools, supported, loading: poolsLoading } = useAccountPools();
  const { context, loading, settling, damaged, apply, setCoversChildren } = useSessionPools(sessionKey);
  const harness = useChatHarness(sessionKey);
  // Until the chat's row is read, nothing says whether a harness limits which pools it can run on.
  const row = useSessionIndexRead(sessionKey);
  const placeLoading = row.answered === 0 && !row.failed;
  const value = context.sessionPool?.poolId ?? null;
  const coversChildren = context.sessionPool?.coversChildren ?? true;
  const gw = useGateway();
  const { pick, dialog, busy } = usePoolPick({
    chatKey: sessionKey,
    pools,
    value,
    context,
    coversChildren,
    readNow: sessionKey ? () => readChatPoolNow(gw, sessionKey) : null,
    apply: (poolId) => apply(poolId),
  });

  const unreadable = isActivePoolUnreadable(context.activePool);

  if (!unreadable && !supported && !poolsLoading && !loading) {
    return (
      <p data-this-chat-account-pool className="px-1 text-sm text-muted-foreground">
        This runtime does not have account pools, so every chat runs on the one list of accounts.
      </p>
    );
  }
  // The chat itself has the card that says what to do.
  if (damaged) {
    return (
      <p data-this-chat-account-pool className="px-1 text-sm text-muted-foreground">
        {DAMAGED_CHAT_TITLE}.
      </p>
    );
  }
  if (loading || poolsLoading || placeLoading || !context.activePool) {
    return (
      <div data-this-chat-account-pool role="status" className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        Loading this chat's account pool…
      </div>
    );
  }
  const active = context.activePool;
  const inheritTarget: PoolFallback | null =
    value === null ? { id: active.id, name: active.name, source: active.source } : active.inheritedFallback;

  return (
    <div data-this-chat-account-pool className="space-y-3">
      <div className="rounded-xl bg-card shadow-surface">
        <AccountPoolChooser
          variant="inline"
          label="Account pool for this chat"
          pools={pools}
          value={value}
          active={active}
          policy={context.projectPoolPolicy}
          allowInherit
          inheritTarget={inheritTarget}
          harness={harness}
          disabled={readOnly || busy || settling}
          onChange={pick}
          coversChildren={{ value: coversChildren, onChange: (next) => void setCoversChildren(next) }}
        />
      </div>
      <p data-settings-item="precedence" className="px-1 text-xs leading-[1.45] text-muted-foreground">
        Precedence: {PRECEDENCE}
      </p>
      {dialog}
    </div>
  );
}
