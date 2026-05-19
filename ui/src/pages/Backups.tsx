import { useState } from "react";
import { Archive } from "lucide-react";
import PageShell from "@/components/PageShell";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import ExportsPanel from "./backups/ExportsPanel";
import ImportsPanel from "./backups/ImportsPanel";
import AuditPanel from "./backups/AuditPanel";

export default function Backups() {
  const [tab, setTab] = useState("exports");

  return (
    <PageShell maxWidth="full">
      <div className="w-full space-y-6">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-sidebar-accent flex items-center justify-center shrink-0">
            <Archive className="w-5 h-5 text-brand-icon" strokeWidth={2} />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-semibold leading-tight">Backups</h1>
            <p className="text-sm text-muted-foreground mt-1">
              Export and restore agents, skills, workspaces, sessions, and jobs as zip archives.
            </p>
          </div>
        </div>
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
