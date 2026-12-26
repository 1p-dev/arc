import { forwardRef, useCallback, useMemo, useState, type ButtonHTMLAttributes } from "react";
import { Link } from "react-router-dom";
import { ExternalLink, Layers } from "lucide-react";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { TOUCH_REACH, WARN_TEXT } from "@/components/chat/model-picker/pickerStyles";
import { CHAT_POOL_SETTINGS_ADDRESS } from "@/components/chat-settings/chat-settings-link";
import { useChatSettingsRoute } from "@/components/chat-settings/useChatSettingsRoute";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
import { useAccountPools } from "@/gateway/accountPools";
import { useGateway } from "@/gateway/hooks";
import { isActivePoolUnreadable, type PoolFallback } from "@/gateway/poolContext";
import { readChatPoolNow } from "@/gateway/readChatPoolNow";
import { cn } from "@/lib/utils";
import { AccountPoolChooser, MANAGE_POOLS_PATH } from "./AccountPoolChooser";
import { chipPresentation, inForceSentence, withPoolDraft } from "./pool-chooser-model";
import { usePoolPick } from "./usePoolPick";

const Trigger = forwardRef<
  HTMLButtonElement,
  { name: string; tag: string | null; quiet: boolean; ready: boolean; danger: boolean } & ButtonHTMLAttributes<HTMLButtonElement>
>(function Trigger({ name, tag, quiet, ready, danger, className, ...rest }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      aria-busy={!ready}
      data-composer-pool-trigger
      data-pool-quiet={quiet ? "true" : undefined}
      data-pool-name={name}
      className={cn(
        // Icon-only 28px trigger beside the model picker so the pool name never crowds a narrow composer.
        "relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] transition-colors",
        "hover:bg-accent aria-expanded:bg-accent dark:hover:bg-sidebar-primary dark:aria-expanded:bg-sidebar-primary",
        danger ? WARN_TEXT : quiet ? "text-muted-foreground" : "text-foreground",
        !ready && "invisible",
        className,
      )}
    >
      <span aria-hidden className={cn(TOUCH_REACH, "-inset-2")} />
      <span className="sr-only">
        Account pool: {name}
        {tag ? `, ${tag}` : ""}
      </span>
      <Layers className="h-4 w-4 shrink-0" aria-hidden />
    </button>
  );
});

/**
 * The composer's account pool icon, beside the model picker: muted while on the Default tier and full foreground when a
 * pool is chosen. Never shows the pool name in the composer (the name lives in its tooltip and popover menu), and stays
 * hidden when only one pool exists (unless the chat points at a deleted pool) or on a runtime without pools.
 */
export function ChatPoolChip({ sessionKey }: { sessionKey: string | null }) {
  // A composer drawn outside a chat model (a tree with no model picker either) has no pool to choose.
  const chat = useChatModelOptional();
  return chat ? <ChatPoolChipInner chat={chat} sessionKey={sessionKey} /> : null;
}

function ChatPoolChipInner({
  chat,
  sessionKey,
}: {
  chat: NonNullable<ReturnType<typeof useChatModelOptional>>;
  sessionKey: string | null;
}) {
  const { pools, supported } = useAccountPools();
  const [open, setOpen] = useState(false);
  const settings = useChatSettingsRoute({ sessionKey, readOnly: false });
  const context = useMemo(
    () => withPoolDraft(chat.poolContext, chat.poolDraft, pools),
    [chat.poolContext, chat.poolDraft, pools],
  );
  const value = context.sessionPool?.poolId ?? null;
  const coversChildren = context.sessionPool?.coversChildren ?? true;
  const apply = useCallback((poolId: string | null) => chat.selectPool(poolId), [chat]);
  const gw = useGateway();
  const { poolDraft, blankChatProjectId } = chat;
  const readNow = useMemo(
    () =>
      sessionKey
        ? async () => {
            const now = await readChatPoolNow(gw, sessionKey, blankChatProjectId);
            return now && withPoolDraft(now, poolDraft, pools);
          }
        : null,
    [blankChatProjectId, gw, poolDraft, pools, sessionKey],
  );
  const { pick, dialog } = usePoolPick({
    chatKey: sessionKey,
    pools,
    value,
    context,
    coversChildren,
    readNow,
    apply,
    holdSend: chat.holdSendUntil,
  });

  const active = context.activePool;
  const unreadable = isActivePoolUnreadable(active);
  if (!unreadable && (!supported || (pools.length <= 1 && (active?.exists ?? true)))) return null;
  const shown = chipPresentation(active);
  // What clearing the chat's own pool lands on: what the chat would follow, or, when it follows already, what it is on.
  const inheritTarget: PoolFallback | null =
    value === null && active
      ? { id: active.id, name: active.name, source: active.source }
      : (active?.inheritedFallback ?? null);

  const trigger = (
    <Trigger
      name={shown.name}
      tag={shown.tag}
      quiet={shown.quiet}
      ready={active !== null}
      danger={unreadable || (active !== null && !active.exists)}
    />
  );
  const withTooltip = (node: React.ReactElement) => (
    <ComposerActionTooltip
      icon={<Layers className="h-4 w-4" />}
      title={unreadable ? "Account pools: unavailable" : active ? `Account pool: ${active.name}` : "Account pool"}
      description={active ? `${inForceSentence(active)} Choose which pool's accounts run this chat.` : "Choose which pool's accounts run this chat."}
      suppressed={open || active === null}
    >
      {node}
    </ComposerActionTooltip>
  );

  const canOpenPoolSettings =
    Boolean(sessionKey && settings.available) &&
    (!settings.areas ||
      settings.areas.some((area) =>
        area.sections.some((section) => section.id === CHAT_POOL_SETTINGS_ADDRESS),
      ));

  return (
    <>
      {/* A hairline between the model picker and this chip, as in the approved picture. */}
      <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />
      <ResponsivePopover
        open={open}
        onOpenChange={setOpen}
        trigger={trigger}
        wrapTrigger={withTooltip}
        title="Account pool"
        description="Choose which account pool runs this chat."
        popover={{
          side: "top",
          align: "start",
          sideOffset: 10,
          collisionPadding: 12,
          "aria-label": "Account pool",
          // Cap to the room Radix leaves above/below the trigger so long pool lists fit any window and scroll inside.
          className:
            "flex max-h-[min(32rem,var(--radix-popover-content-available-height,calc(100dvh-24px)))] w-[min(24rem,calc(100vw-24px))] flex-col overflow-hidden rounded-[14px] p-0",
        }}
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-pool-popover>
          <AccountPoolChooser
            variant="popover"
            label="Account pool for this chat"
            pools={pools}
            value={value}
            active={active}
            policy={context.projectPoolPolicy}
            allowInherit
            inheritTarget={inheritTarget}
            onChange={(next) => {
              setOpen(false);
              pick(next);
            }}
            footer={
              <>
                {canOpenPoolSettings ? (
                  <Link
                    to={settings.linkTo(CHAT_POOL_SETTINGS_ADDRESS)}
                    state={settings.linkState}
                    onClick={() => setOpen(false)}
                    className="font-medium transition-colors hover:text-foreground"
                  >
                    Chat settings…
                  </Link>
                ) : (
                  <span />
                )}
                <Link
                  to={MANAGE_POOLS_PATH}
                  onClick={() => setOpen(false)}
                  className="inline-flex items-center gap-1 font-medium transition-colors hover:text-foreground"
                >
                  Accounts &amp; Pools
                  <ExternalLink className="h-3 w-3" aria-hidden />
                </Link>
              </>
            }
          />
        </div>
      </ResponsivePopover>
      {dialog}
    </>
  );
}
