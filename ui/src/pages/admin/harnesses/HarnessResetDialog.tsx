import type { ReactNode, RefObject } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { QuietScroller } from "@/components/QuietScroller";
import { Button } from "@/components/ui/button";
import type { HarnessResetKeeps } from "@/gateway/harnessPool";
import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME } from "@/gateway/accountPools";
import { agentsSetUpOn, POOL_SET_BEFORE } from "./harness-settings-fault-words";

/** What the person is asked to confirm, fixed when the window opens so a later read can't change it under them. */
export type HarnessResetAsk = {
  resetKeeps: HarnessResetKeeps;
  /** The pool that will pay; absent for a harness on a computer's own sign-in. */
  pool?: { id: string; name: string };
  /** The settings that are lost when nothing is kept. */
  lost: string[];
};

function Strong({ children }: { children: ReactNode }) {
  return <span className="font-medium text-foreground">{children}</span>;
}

function LostSettings({ lost }: { lost: string[] }) {
  return (
    <div className="space-y-1" data-harness-reset-lost>
      <p className="font-medium text-foreground">These saved settings are lost:</p>
      <ul className="list-disc space-y-0.5 pl-4">
        {lost.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

/** The last line when only the pool is damaged. */
function restStays(name: string): string {
  return `${name}'s other settings stay as they are, except any that can't be read.`;
}

function PoolResetText({ name, pool, ask }: { name: string; pool: { id: string; name: string }; ask: HarnessResetAsk }) {
  const keepsRest = ask.resetKeeps === "rest";
  return (
    <>
      {keepsRest ? <p>This replaces the damaged pool setting.</p> : null}
      {pool.id === DEFAULT_POOL_ID ? (
        <p>
          <Strong>{pool.name}</Strong> will pay for chats of {agentsSetUpOn(name)}, when no pool is {POOL_SET_BEFORE}.
        </p>
      ) : (
        <p>
          When no pool is {POOL_SET_BEFORE}, <Strong>{pool.name}</Strong> will pay for chats of {agentsSetUpOn(name)}, except
          those on Arc, which use {DEFAULT_POOL_NAME}.
        </p>
      )}
      {keepsRest ? null : <LostSettings lost={ask.lost} />}
      <p>
        <Strong>Chats paid by {pool.name} can use its accounts,</Strong> including any you had taken out of {name}&apos;s
        own list.
      </p>
      <p>
        {keepsRest
          ? restStays(name)
          : "This cannot be undone. Your accounts, pools and chats stay as they are."}
      </p>
    </>
  );
}

function SignInResetText({ name, ask }: { name: string; ask: HarnessResetAsk }) {
  const noPool = `${name} runs on each computer's own sign-in, so there is no pool to choose.`;
  if (ask.resetKeeps === "rest") {
    return (
      <>
        <p>This removes a damaged pool setting. {noPool}</p>
        <p>{restStays(name)}</p>
      </>
    );
  }
  return (
    <>
      <p>{noPool}</p>
      <LostSettings lost={ask.lost} />
      <p>
        <Strong>Sign-ins you took out can be used again</Strong> until you take them out again.
      </p>
      <p>This cannot be undone. Your computers stay signed in.</p>
    </>
  );
}

function wordsOf(name: string, { pool, resetKeeps }: HarnessResetAsk): { title: string; action: string } {
  if (!pool) {
    return resetKeeps === "rest"
      ? { title: `Reset ${name}'s pool setting?`, action: "Reset pool setting" }
      : { title: `Reset ${name}'s settings?`, action: "Reset settings" };
  }
  return resetKeeps === "rest"
    ? { title: `Use ${pool.name} for ${name}?`, action: `Use ${pool.name}` }
    : { title: `Reset ${name} and use ${pool.name}?`, action: `Reset and use ${pool.name}` };
}

/** Asks before a harness's damaged settings are reset: which pool will pay, and everything that is lost. */
export function HarnessResetDialog({
  name,
  ask,
  busy,
  error,
  returnFocusTo,
  onCancel,
  onConfirm,
}: {
  name: string;
  /** Null while nothing is asked. */
  ask: HarnessResetAsk | null;
  busy: boolean;
  /** Why the last try changed nothing, when it can simply be tried again. */
  error: string | null;
  /** The button that opened the window: focus goes back to it, since the window has no trigger of its own. */
  returnFocusTo: RefObject<HTMLButtonElement>;
  onCancel: () => void;
  onConfirm: (ask: HarnessResetAsk) => void;
}) {
  if (!ask) return null;
  const { title, action } = wordsOf(name, ask);
  return (
    <AlertDialog open onOpenChange={(open) => (open || busy ? undefined : onCancel())}>
      <AlertDialogContent
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden rounded-2xl p-0"
        data-harness-reset-confirm={ask.resetKeeps}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocusTo.current?.focus();
        }}
      >
        <QuietScroller frameClassName="flex-auto" className="grid gap-4 overflow-y-auto overscroll-contain bg-background p-6">
          <AlertDialogHeader className="text-left">
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3 text-sm text-muted-foreground">
                {ask.pool ? <PoolResetText name={name} pool={ask.pool} ask={ask} /> : <SignInResetText name={name} ask={ask} />}
              </div>
            </AlertDialogDescription>
            {error ? (
              <p role="alert" className="text-sm font-medium text-destructive" data-harness-reset-error>
                {error}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} className="[@media(pointer:coarse)]:min-h-11">
              Cancel
            </AlertDialogCancel>
            <Button
              type="button"
              variant={ask.resetKeeps === "rest" ? "default" : "destructive"}
              disabled={busy}
              className="[@media(pointer:coarse)]:min-h-11"
              onClick={() => onConfirm(ask)}
              data-harness-reset-confirm-action
            >
              {busy ? "Resetting…" : action}
            </Button>
          </AlertDialogFooter>
        </QuietScroller>
      </AlertDialogContent>
    </AlertDialog>
  );
}
