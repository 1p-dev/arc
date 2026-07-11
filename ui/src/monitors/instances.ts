import { AgentsMonitor } from "./agents";
import { SkillsMonitor } from "./skills";
import { MemorySystemsMonitor } from "./memory-systems";
import { SystemResourcesMonitor } from "./system-resources";
import { ProjectsMonitor } from "./projects";

export const agentsMonitor = new AgentsMonitor();
export const skillsMonitor = new SkillsMonitor();
export const memorySystemsMonitor = new MemorySystemsMonitor();
export const systemResourcesMonitor = new SystemResourcesMonitor();
export const projectsMonitor = new ProjectsMonitor();
