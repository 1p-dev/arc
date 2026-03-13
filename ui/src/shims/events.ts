type Listener = (...args: unknown[]) => void;

class EventEmitter {
  private listeners = new Map<string | symbol, Set<Listener>>();

  on(event: string | symbol, listener: Listener): this {
    const handlers = this.listeners.get(event) ?? new Set<Listener>();
    handlers.add(listener);
    this.listeners.set(event, handlers);
    return this;
  }

  addListener(event: string | symbol, listener: Listener): this {
    return this.on(event, listener);
  }

  off(event: string | symbol, listener: Listener): this {
    const handlers = this.listeners.get(event);
    if (!handlers) return this;
    handlers.delete(listener);
    if (handlers.size === 0) {
      this.listeners.delete(event);
    }
    return this;
  }

  removeListener(event: string | symbol, listener: Listener): this {
    return this.off(event, listener);
  }

  once(event: string | symbol, listener: Listener): this {
    const wrapped: Listener = (...args) => {
      this.off(event, wrapped);
      listener(...args);
    };
    return this.on(event, wrapped);
  }

  emit(event: string | symbol, ...args: unknown[]): boolean {
    const handlers = this.listeners.get(event);
    if (!handlers || handlers.size === 0) {
      return false;
    }

    for (const listener of [...handlers]) {
      listener(...args);
    }
    return true;
  }

  removeAllListeners(event?: string | symbol): this {
    if (typeof event === "undefined") {
      this.listeners.clear();
      return this;
    }

    this.listeners.delete(event);
    return this;
  }

  listenersFor(event: string | symbol): Listener[] {
    return [...(this.listeners.get(event) ?? [])];
  }
}

function once(emitter: EventEmitter, event: string | symbol): Promise<unknown[]> {
  return new Promise((resolve) => {
    emitter.once(event, (...args) => resolve(args));
  });
}

export { EventEmitter, once };
export default EventEmitter;
