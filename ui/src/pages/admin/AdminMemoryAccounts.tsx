import { useState } from "react";
import { Plug, Plus } from "lucide-react";

import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { AddAccountDialog } from "@/components/add-account/AddAccountDialog";
import { MemoryAccountsSection } from "@/components/memory-providers/MemoryAccountsSection";
import { useRefreshMemoryAccounts } from "@/gateway/memoryAccountsApi";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

const TITLE = "Memory Accounts";
const DESCRIPTION =
  "Connected Fold and Fold Community server accounts, where agents keep and search what they remember.";

const MEMORY_ACCOUNTS_ASSIST_DEF = defineAssist({
  id: "admin-memory-accounts",
  title: TITLE,
  coverage: {
    level: "partial",
    notes:
      "The assistant can explain memory accounts, add Fold or Fold Community accounts with memory_accounts, connect spaces to projects, test an account, or move one down to when-picked; switching a paying account to automatic stays the operator's yes.",
  },
  summary:
    "Admin → Memory → Memory Accounts (/admin/memory/accounts): this instance's built-in chat index and bundled Fold Community, plus every Fold or Fold Community server account added here. Add account opens the Memory account modal (Fold or Fold Community). Each added account shows where its memories are kept, what leaves the instance, its Memory switch (used automatically or only when picked), Connect a memory, Test, and Remove.",
  skills: ["ui-memories", "ui-admin"],
  panel: {
    autoOpen: true,
    title: TITLE,
    placeholder: "Ask about memory accounts…",
    greeting: "I can help connect Fold or Fold Community servers, explain what leaves this instance, or troubleshoot a memory account.",
  },
  prompts: [
    {
      id: "explain-memory-accounts",
      label: "What are memory accounts?",
      prompt:
        "Explain the Memory Accounts page: what the built-in entries are, what connecting Fold or a Fold Community server gives my agents, and what leaves this instance.",
    },
    {
      id: "add-memory-account",
      label: "Help me add Fold",
      prompt: "Walk me through connecting a Fold or Fold Community account and linking its spaces to my projects.",
    },
  ],
});

/**
 * Admin › Memory › Memory Accounts (`/admin/memory/accounts`), moved off
 * `/admin/accounts` (D-1205) so AI Accounts holds AI providers, pools and
 * routers alone while Memory Accounts sits beside Engram and Fold Community
 * with its own `+ Add account` action for Fold and Fold Community.
 */
export default function AdminMemoryAccounts() {
  useAssistDefinition(MEMORY_ACCOUNTS_ASSIST_DEF, "page");
  const refresh = useRefreshMemoryAccounts();
  const [addOpen, setAddOpen] = useState(false);

  return (
    <PageShell
      pageHeader={
        <PageHeader
          icon={Plug}
          title={TITLE}
          titleAction={
            <AssistExplainButton
              prompt="Explain the Memory Accounts page: what the built-in accounts are, how Fold and Fold Community accounts work, and how the Memory switch controls automatic search."
              title="Help with Memory Accounts"
            />
          }
          description={DESCRIPTION}
          actions={
            <button
              type="button"
              onClick={() => setAddOpen(true)}
              data-memory-add-account
              className="flex items-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 [@media(pointer:coarse)]:min-h-11"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Add account
            </button>
          }
        />
      }
    >
      <div className="max-w-3xl space-y-6" data-memory-accounts-page data-assist-surface="Admin › Memory Accounts">
        <MemoryAccountsSection showHeading={false} onAddAccount={() => setAddOpen(true)} />
      </div>
      <AddAccountDialog
        open={addOpen}
        opensOn={{ step: "choose", group: "memory" }}
        onClose={() => setAddOpen(false)}
        onAdded={() => void refresh()}
      />
    </PageShell>
  );
}
