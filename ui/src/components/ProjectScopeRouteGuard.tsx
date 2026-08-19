import { Navigate, Outlet, useLocation } from "react-router-dom";

import { useProject } from "@/contexts/ProjectContext";
import { allProjectsRouteDestination } from "@/lib/project-routes";

export function ProjectScopeRouteGuard() {
  const location = useLocation();
  const { enabled, allProjects, ready } = useProject();

  if (!ready) return null;

  const destination = allProjectsRouteDestination(
    location.pathname,
    enabled && allProjects,
  );

  return destination ? <Navigate to={destination} replace /> : <Outlet />;
}
