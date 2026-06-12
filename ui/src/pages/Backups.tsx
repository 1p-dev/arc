import { useState } from "react";
import { Archive } from "lucide-react";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import ExportsPanel from "./backups/ExportsPanel";
import ImportsPanel from "./backups/ImportsPanel";
import AuditPanel from "./backups/AuditPanel";

const BACKUPS_ASSIST_DEF = defineAssist({
  id: "backups",
  title: "Backups",
  coverage: {
    level: "info",
    notes:
      "Snapshot and restore are sensitive operator actions with no agent tool wired; explain, do not " +
      "perform.",
  },
  summary:
    "The Backups page: snapshot and restore the instance's state -- exports, imports, and an audit log " +
    "of what changed.",
  context:
    "Taking a snapshot and restoring from one are sensitive, operator-driven actions, and no agent tool " +
    "performs them. Explain what export, import, and the audit log do, and let the operator run them.",
  panel: {
    title: "Backups",
    placeholder: "Ask about backups…",
  },
});

export default function Backups() {
  useAssistDefinition(BACKUPS_ASSIST_DEF, "page");
  const [tab, setTab] = useState("exports");

  return (
    <PageShell maxWidth="full">
      <div className="w-full space-y-6">
        <PageHeader
          icon={Archive}
          title="Backups"
          description="Export and restore agents, skills, workspaces, sessions, and jobs as zip archives."
        />
        <Tabs value={tab} onValueChange={setTab} className="w-full">
          <TabsList>
            <TabsTrigger value="exports">Exports</TabsTrigger>
            <TabsTrigger value="imports">Imports</TabsTrigger>
            <TabsTrigger value="audit">Audit Log</TabsTrigger>
          </TabsList>
          <TabsContent value="exports" className="mt-6">
            <ExportsPanel />
          </TabsContent>
          <TabsContent value="imports" className="mt-6">
            <ImportsPanel />
          </TabsContent>
          <TabsContent value="audit" className="mt-6">
            <AuditPanel />
          </TabsContent>
        </Tabs>
      </div>
    </PageShell>
  );
}
