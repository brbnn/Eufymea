export class OperationCanceledError extends Error {
  constructor(message = "Operation canceled") {
    super(message);
    this.name = "OperationCanceledError";
  }
}

function errorFromSignal(signal: AbortSignal): OperationCanceledError {
  const reason = signal.reason;
  if (reason instanceof OperationCanceledError) return reason;
  if (reason instanceof Error && reason.message) return new OperationCanceledError(reason.message);
  return new OperationCanceledError();
}

export function isOperationCanceled(error: unknown): boolean {
  return error instanceof OperationCanceledError
    || (error instanceof Error && error.name === "AbortError");
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw errorFromSignal(signal);
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(errorFromSignal(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return promise;

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(errorFromSignal(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * FIFO mutex whose queued callers may give up without allowing later callers
 * to overtake the operation that still owns the lock.
 */
export class AbortableMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(label: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    void label;
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });

    try {
      await raceWithAbort(previous, signal);
    } catch (error) {
      // Keep this canceled queue position closed until the preceding owner is
      // done. Otherwise a later camera command could overtake it.
      void previous.then(release, release);
      throw error;
    }

    try {
      throwIfAborted(signal);
      return await fn();
    } finally {
      release();
    }
  }
}
