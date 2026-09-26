export type ChannelAgnosticViolation = {
  line: number;
  reason: string;
};

export function findChannelAgnosticBoundaryViolations(
  content: string,
  fileName?: string,
  options?: {
    checkModuleSpecifiers?: boolean;
    checkConfigPaths?: boolean;
    checkChannelComparisons?: boolean;
    checkChannelAssignments?: boolean;
    moduleSpecifierMatcher?: (specifier: string) => boolean;
  },
): ChannelAgnosticViolation[];
export function findChannelCoreReverseDependencyViolations(
  content: string,
  fileName?: string,
): ChannelAgnosticViolation[];
export function findAcpUserFacingChannelNameViolations(content: string, fileName?: string): ChannelAgnosticViolation[];
export function findSystemMarkLiteralViolations(content: string, fileName?: string): ChannelAgnosticViolation[];
