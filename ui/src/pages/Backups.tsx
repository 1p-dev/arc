import { useState } from "react";
import PageShell from "@/components/PageShell";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import ExportsPanel from "./backups/ExportsPanel";
import ImportsPanel from "./backups/ImportsPanel";
import AuditPanel from "./backups/AuditPanel";

export default function Backups() {
  const [tab, setTab] = useState("exports");

  return (
    <PageShell maxWidth="full">
      <div className="max-w-5xl mx-auto">
        <p className="text-sm text-muted-foreground mb-6">
          Export and restore agents, skills, workspaces, sessions, and jobs as zip archives.
        </p>
        <Tabs value={tab} onValueChange={setTab} className="w-full">
          <TabsList className="mb-4">
            <TabsTrigger value="exports">Exports</TabsTrigger>
            <TabsTrigger value="imports">Imports</TabsTrigger>
            <TabsTrigger value="audit">Audit Log</TabsTrigger>
          </TabsList>
          <TabsContent value="exports">
            <ExportsPanel />
          </TabsContent>
          <TabsContent value="imports">
            <ImportsPanel />
          </TabsContent>
          <TabsContent value="audit">
            <AuditPanel />
          </TabsContent>
        </Tabs>
      </div>
    </PageShell>
  );
}
