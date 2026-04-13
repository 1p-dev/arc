type RuntimeShape = unknown;

let runtime: RuntimeShape | null = null;

export function setEmailRuntime(r: RuntimeShape): void {
  runtime = r;
}

export function getEmailRuntime(): RuntimeShape {
  if (!runtime) {
    throw new Error("email channel runtime not yet initialised — setEmailRuntime() was not called by the host");
  }
  return runtime;
}
