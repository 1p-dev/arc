import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Info, MessageSquare } from "lucide-react";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { useStartChat } from "@/hooks/useStartChat";
import { ANTIGRAVITY_SETUP_PROMPT, ANTIGRAVITY_SETUP_SKILL } from "@/lib/machineSignIn";

/**
 * The connect step of a card whose sign-in happens in the provider's own app
 * (`assistant-setup`, Google Antigravity, plan A-1126-42): no sign-in button and
 * no key field. Arc sends instructions to the person's own Antigravity app, on
 * their own sign-in, so the step says how signing in works here, in three steps,
 * and offers one button that opens a chat with the
 * assistant on the antigravity-setup skill (`useStartChat`), which installs the
 * app on a computer the person chooses and has them approve Google's sign-in
 * there.
 */
export function AssistantSetupForm() {
  const startChat = useStartChat();
  const [opening, setOpening] = useState(false);
  const open = async () => {
    setOpening(true);
    try {
      await startChat({ prompt: ANTIGRAVITY_SETUP_PROMPT, skills: [ANTIGRAVITY_SETUP_SKILL] });
    } catch (err) {
      toast.error(`Couldn't open the chat: ${err instanceof Error ? err.message : String(err)}`);
      setOpening(false);
    }
  };
  return (
    <div className="space-y-4" data-assistant-setup>
      <div className={SECTION_LIST_CLASS}>
        <div className="space-y-3 px-4 py-4 text-sm leading-relaxed text-foreground">
          <p className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Info aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
            Signing in works differently here
          </p>
          <p>
            Your Google subscription (Google AI Pro or Ultra, or free use) works through Google's own Antigravity app.
            Arc installs that app on one of your computers, you sign in to Google there, and Arc sends your Antigravity
            agents' instructions to it.
          </p>
          <p>
            Your sign-in stays on that computer, in Google's app: Arc doesn't copy it, and nothing switches between
            Google accounts. Your assistant sets this up with you in a chat.
          </p>
        </div>
        <ol className="space-y-2 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
          <Step n={1}>Your assistant asks which computer to use, and installs Google's Antigravity app there.</Step>
          <Step n={2}>Google's sign-in opens on that computer. You approve it there, with Google.</Step>
          <Step n={3}>The account appears in Accounts, with its usage. Antigravity agents can then run on it.</Step>
        </ol>
      </div>
      <div className="space-y-2">
        <Button
          type="button"
          onClick={() => void open()}
          disabled={opening}
          data-assistant-setup-start
          className="w-full gap-1.5 sm:w-auto [@media(pointer:coarse)]:min-h-11"
        >
          <MessageSquare aria-hidden="true" className="h-4 w-4" />
          Set up with my assistant
        </Button>
        <p className="text-xs text-muted-foreground">Opens a chat with your assistant. Nothing is installed until you say so there.</p>
      </div>
      {/* Every connect step names the provider's data terms (provider-data-terms.test.tsx); here there is no box to
          tick, since Arc sends nothing until the chat, so it is said once. */}
      <p className="text-xs leading-relaxed text-muted-foreground" data-provider-data-terms-note>
        Google handles your data under its own terms, not Player One's. Check how it uses your data, including whether
        it trains on it, before you sign in.
      </p>
    </div>
  );
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <span
        aria-hidden="true"
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium text-foreground"
      >
        {n}
      </span>
      <span className="pt-0.5">
        <span className="sr-only">Step {n}: </span>
        {children}
      </span>
    </li>
  );
}
