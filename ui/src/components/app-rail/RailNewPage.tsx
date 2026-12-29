import { useNavigate } from "react-router-dom";
import type { CreateAppPageParams } from "@/components/pages/apps-pages-api";
import { NewPageDialog } from "@/components/pages/NewPageDialog";
import { pageHref } from "@/components/pages/page-types";
import { useAllPageApps, useAppPages } from "@/components/pages/useAppPages";
import { useProject } from "@/contexts/ProjectContext";

export interface RailNewPageProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** "New page" from the plus: the dialog of Manage > Apps > Pages, which then opens the page. Loaded when first asked for. */
export default function RailNewPage({ open, onOpenChange }: RailNewPageProps) {
  const navigate = useNavigate();
  const { projects } = useProject();
  const { pages, createPage } = useAppPages();
  const { apps } = useAllPageApps(open);

  const create = async (params: CreateAppPageParams): Promise<boolean> => {
    const before = new Set(pages.map((page) => page.id));
    const after = await createPage(params);
    if (!after) return false;
    const made = after.find((page) => !before.has(page.id));
    if (made) navigate(pageHref(made.id));
    return true;
  };

  return <NewPageDialog open={open} onOpenChange={onOpenChange} apps={apps} projects={projects} onCreate={create} />;
}
