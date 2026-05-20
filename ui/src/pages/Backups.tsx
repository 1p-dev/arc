import { useState } from "react";
import { Archive } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import ExportsPanel from "./backups/ExportsPanel";
import ImportsPanel from "./backups/ImportsPanel";
import AuditPanel from "./backups/AuditPanel";

export default function Backups() {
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
