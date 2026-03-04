/**
 * openclaw-test -- test harness for OpenClaw gateway systems.
 *
 * Provides WebSocket RPC, SSH server inspection, agent trace
 * collection, and assertion helpers for end-to-end testing.
 */

// Core clients
export { GatewayTestClient, PairingRequiredError, loadOrCreateDeviceIdentity } from "./gateway-client.js";
export { GatewaySSH } from "./ssh-client.js";
export { TraceCollector } from "./trace-collector.js";

// Setup and config
export { loadConfig, createTestContext, teardownTestContext } from "./setup.js";
export type { TestContext } from "./setup.js";

// Assertions -- trajectory
export {
  expectToolCalled,
  expectToolNotCalled,
  expectToolCalledBefore,
  expectToolCalledWithArgs,
  expectToolCallCount,
  expectToolCallCountAtLeast,
  expectNoForbiddenTools,
  expectSpawnedChild,
  expectChildCompleted,
  expectTraceCompleted,
  expectToolResultContains,
} from "./assertions.js";

// Assertions -- server-side (SSH)
export {
  expectJobInDb,
  expectTaskCountInDb,
  expectRunStatusInDb,
  expectToolDenied,
  expectPluginLoaded,
  expectSkillsSynced,
  expectGatewayRunning,
  expectNoOrphanedContainers,
  expectWorkspaceExists,
  expectFileExists,
  expectDbTablesExist,
} from "./server-assertions.js";

// Fixtures
export {
  createTestJob,
  createTestRun,
  addTestTask,
  saveTestPlan,
  getTestPlan,
  completeTestRun,
  claimTestTask,
  completeTestTask,
  cleanupJob,
} from "./fixtures.js";

// Types
export type {
  TestConfig,
  GatewayFrame,
  HelloPayload,
  DeviceIdentity,
  EventFilter,
  AgentEvent,
  Unsubscribe,
  ToolResult,
  TraceEventType,
  TraceEvent,
  Trace,
  DockerContainer,
  JobCreateInput,
  RunCreateInput,
  TaskAddInput,
} from "./types.js";
