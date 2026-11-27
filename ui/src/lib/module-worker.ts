/**
 * Start a module worker from the URL the build gives its script. A browser refuses a worker script from another
 * origin, and the bundle's files may be served from one (a UI asset origin, runtime/src/gateway/control-ui-asset-origin.ts),
 * so a cross-origin script is started through a one-line blob: module that imports it. The worker then runs with the
 * page's origin and the page's CSP (a blob: worker inherits its creator's policy): its script must be allowed by
 * script-src, which lists the asset origin, and blob: is already there. Same-origin, the worker starts from its URL as
 * before.
 */
export function startModuleWorker(scriptUrl: string, options: { name?: string } = {}): Worker {
  const url = new URL(scriptUrl, self.location.href);
  if (url.origin === self.location.origin) {
    return new Worker(url, { type: "module", name: options.name });
  }
  const shim = URL.createObjectURL(new Blob([`import ${JSON.stringify(url.href)};`], { type: "text/javascript" }));
  const worker = new Worker(shim, { type: "module", name: options.name });
  // Freed once the worker has spoken or failed, by which time it has long read the blob. Not at once: engines have
  // differed on whether a worker still loading may lose a URL revoked under it.
  const revoke = () => URL.revokeObjectURL(shim);
  worker.addEventListener("message", revoke, { once: true });
  worker.addEventListener("error", revoke, { once: true });
  return worker;
}
