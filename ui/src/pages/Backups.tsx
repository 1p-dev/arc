import { useEffect, useState } from "react";
import PageShell from "@/components/PageShell";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSetPageSubtitle } from "../contexts/PageSubtitleContext";
import ExportsPanel from "./backups/ExportsPanel";
import ImportsPanel from "./backups/ImportsPanel";
import AuditPanel from "./backups/AuditPanel";

export default function Backups() {
  const [tab, setTab] = useState("exports");
  const setSubtitle = useSetPageSubtitle("/backups");
  useEffect(() => {
    setSubtitle("Export and restore platform state");
  }, [setSubtitle]);

  return (
    <PageShell>
      <div className="max-w-5xl mx-auto">
        <h1 className="text-2xl font-semibold mb-1">Backups</h1>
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
