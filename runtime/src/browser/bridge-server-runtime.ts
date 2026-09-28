import { createLazyRuntimeMethodBinder, createLazyRuntimeModule } from "../shared/lazy-runtime.js";

// The sandbox browser bridge (an express server, about 85 modules with its
// dependencies) loads when a sandbox first starts or stops a bridge. The sandbox
// modules that call these sit on the gateway's eager import graph, and most
// runs never start a sandbox browser.
const loadBridgeServer = createLazyRuntimeModule(() => import("./bridge-server.js"));
const bindBridgeServer = createLazyRuntimeMethodBinder(loadBridgeServer);

export const startBrowserBridgeServer = bindBridgeServer((runtime) => runtime.startBrowserBridgeServer);
export const stopBrowserBridgeServer = bindBridgeServer((runtime) => runtime.stopBrowserBridgeServer);
