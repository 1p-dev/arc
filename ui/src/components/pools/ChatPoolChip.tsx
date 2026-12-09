import { forwardRef, useCallback, useMemo, useState, type ButtonHTMLAttributes } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ExternalLink, Layers } from "lucide-react";
import { ComposerActionTooltip, EXPANDING_CONTROL_TOOLTIP_DELAY_MS } from "@/components/chat/ComposerActionTooltip";
import { TOUCH_REACH, WARN_TEXT } from "@/components/chat/model-picker/pickerStyles";
import { useChatSettingsRoute } from "@/components/chat-settings/useChatSettingsRoute";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
import { useAccountPools } from "@/gateway/accountPools";
import type { PoolFallback } from "@/gateway/poolContext";
import { cn } from "@/lib/utils";
import { AccountPoolChooser, MANAGE_POOLS_PATH } from "./AccountPoolChooser";
import { chipPresentation, inForceSentence, withPoolDraft } from "./pool-chooser-model";
import { usePoolPick } from "./usePoolPick";

/** The chat's Account pool page in Chat settings (`?settings=account-pool`). */
export const CHAT_POOL_SETTINGS_ADDRESS = "account-pool";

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
      className={cn(
        // The model picker's 28px trigger beside it, so the two read as one family.
        "relative inline-flex h-7 min-w-0 shrink items-center gap-1.5 rounded-[9px] pl-[9px] pr-2 text-xs font-medium tracking-[-0.154px] transition-colors",
        "hover:bg-accent aria-expanded:bg-accent dark:hover:bg-sidebar-primary dark:aria-expanded:bg-sidebar-primary",
        danger ? WARN_TEXT : quiet ? "text-muted-foreground" : "text-foreground",
        !ready && "invisible",
        className,
      )}
    >
      <span aria-hidden className={cn(TOUCH_REACH, "inset-x-0 -inset-y-2")} />
      <span className="sr-only">Account pool: </span>
      <Layers className="h-4 w-4 shrink-0" aria-hidden />
      <span data-composer-pool-label className="min-w-0 truncate">
        {name}
      </span>
      {tag ? (
        <>
          <span aria-hidden className="h-[3px] w-[3px] shrink-0 rounded-full bg-muted-foreground [corner-shape:round]" />
          <span className="sr-only">, </span>
          <span data-composer-pool-tag className="shrink-0 font-normal text-muted-foreground">
            {tag}
          </span>
        </>
      ) : null}
      <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
});

/**
 * The composer's account pool chip, beside the model picker: quiet "Default" while no chat, agent or project pool is
 * set, and the pool's name with where it came from ("G1 · Chat") when one is. It opens the unified chooser as a
 * popover (a sheet on a phone). A pick writes at once, asking first when it is outside the project's allowed pools;
 * on a chat that has not started it rides the first message. Not drawn on a runtime that has no pools.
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
  const { pick, dialog } = usePoolPick({ pools, value, context, coversChildren, apply });

  if (!supported) return null;
  const active = context.activePool;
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
      danger={active !== null && !active.exists}
    />
  );
  const withTooltip = (node: React.ReactElement) => (
    <ComposerActionTooltip
      icon={<Layers className="h-4 w-4" />}
      title="Account pool"
      description={active ? `${inForceSentence(active)} Choose which pool's accounts run this chat.` : "Choose which pool's accounts run this chat."}
      delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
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
      <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-border" />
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
