/**
 * The Add an account dialog's spaces step (`MemorySpacesStep`) in the dialog's own frame, over a fake gateway: an
 * account added with Fold's token reaches four spaces, one at each level, one connected here already and one reached
 * by a source added by hand. Connecting "Style guide" is refused, as the runtime would refuse it, so the refusal shows
 * on its row while the rest go on. Nothing here ships; it sits outside the app's entry graph and is served by `vite`
 * from `ui/` at `/dev-cards/gallery-memory-spaces-step.html`; `gallery-memory-spaces.shoot.mjs` shoots it.
 * `theme=dark` applies the app's theme class; `ticked=1` ticks the first space.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { FRAME_DESKTOP, FRAME_PHONE } from "../src/components/add-account/frame";
import { MemorySpacesStep } from "../src/components/memory-providers/MemorySpacesStep";
import { Dialog, DialogContent } from "../src/components/ui/dialog";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import type { AccountSpace, MemoryAccount } from "../src/gateway/memoryAccountsApi";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { useSurface } from "../src/hooks/use-surface";
import { cn } from "../src/lib/utils";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const DECLARES = { serves: ["notes", "files"], hitOpens: "file-lines", dateFilter: false, sleep: "provider", sharesWith: [], copiesOut: false, copiesIn: true, meters: [] };
const ACCOUNT = {
  id: "fold-cloud:1", provider: "fold-cloud", providerName: "Fold", name: "Fold", own: false, host: "query.fold.example", runs: "outside",
  bills: "pay_per_use", takesSaves: true, savesFromAgents: false, place: "when-picked", stepOpen: true, connected: 0, connectsSpaces: true, selfRun: false, declares: DECLARES,
} as MemoryAccount;
const SPACES: AccountSpace[] = [
  { id: "launch-notes", title: "Launch notes", summary: "What the team decided about the autumn launch, and why.", owner: "Acme Bakery", level: "contribute", payer: "you" },
  { id: "style-guide", title: "Style guide", summary: "Voice, colours and the words we never use.", owner: "Brand team", level: "edit", payer: "other" },
  { id: "press", title: "Press kit", summary: "Read-only copies of what the press may be told.", owner: "Comms", level: "read", payer: "other" },
  { id: "recipes", title: "Recipes", summary: "", owner: "Acme Bakery", level: "admin", payer: "you", connectedHere: [{ sourceId: "s1", name: "Recipes", ref: "fold:recipes", manual: false, account: { id: "fold-cloud:1", name: "Fold" }, refusal: "unused" }] },
  {
    id: "handbook", title: "Handbook", summary: "How we run the shop.", owner: "Acme Bakery", level: "contribute", payer: "you",
    connectedHere: [{ sourceId: "s2", name: "Shop handbook", ref: "fold:handbook", manual: true, refusal: "That space is already reached here by Shop handbook (fold:handbook). A space is connected once. To connect it from the account, first remove the Fold source Shop handbook (fold:handbook), from its projects' Fold sources or with fold_sources action=delete id=s2 confirm=s2." }],
  },
];

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  if (method === "memory_accounts.connect") {
    if (request?.space === "style-guide") {
      return { type: "res", id: method, ok: false, payload: { error: "memory_space_not_reachable", message: "Fold refused the space: the token has no access to it any more." } } as ResponseFrame;
    }
    return { type: "res", id: method, ok: true, payload: { memory: { name: String(request?.title) } } } as ResponseFrame;
  }
  return shellRequest(method, request ?? {});
}) as GatewayClient["request"];

function Page() {
  const wide = useSurface().desktop;
  return (
    <Dialog open>
      <DialogContent
        showCloseButton={false}
        data-add-account-dialog
        data-add-account-layout={wide ? "rail" : "sheet"}
        safeArea={wide ? undefined : "foot"}
        className={cn(wide ? FRAME_DESKTOP : FRAME_PHONE, wide ? "[--add-account-gutter:2rem]" : "[--add-account-gutter:1rem]", "outline-none")}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-add-account-step="memory-spaces">
          <MemorySpacesStep account={ACCOUNT} spaces={SPACES} onNext={() => {}} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <MemoryRouter>
        <ProjectProvider>
          <TooltipProvider>
            <Page />
          </TooltipProvider>
        </ProjectProvider>
      </MemoryRouter>
    </GatewayContext.Provider>
  </StrictMode>,
);
