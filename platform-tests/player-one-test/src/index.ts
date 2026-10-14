/**
 * player-one-test -- test harness for Player One runtime systems.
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

// Fixtures -- jobs / runs / tasks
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

// Fixtures -- flows / triggers
export {
  createTestFlow,
  deleteTestFlow,
  reregisterFlowTriggers,
  unregisterFlowTriggers,
  listTriggerSubscriptions,
  findSubscriptionsForFlow,
  forceFireTrigger,
  setTriggerState,
  killAllTriggers,
  dispatchChannelEvent,
  getFlowRun,
  listFlowRuns,
  getFlowRunEvents,
  cancelFlowRun,
  waitForFlowRun,
} from "./flow-fixtures.js";
export type {
  TriggerSubscription,
  TriggerFireOutcome,
  FlowRun,
  FlowEventRecord,
  DispatchOutcome,
  DispatchReport,
} from "./flow-fixtures.js";

// Mock HTTP server for poller tests
export { MockHttpServer } from "./mock-http-server.js";
export type { MockResponse } from "./mock-http-server.js";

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
