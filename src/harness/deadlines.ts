export const SETUP_TIMEOUT_MS = 60_000;
export const CLEANUP_TIMEOUT_MS = 10_000;

export async function withHarnessTimeout<T>(
  phase: string,
  ms: number,
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Harness ${phase} deadline exceeded (${ms} ms)`);
      reject(error);
      controller.abort(error);
    }, ms);
  });
  try {
    return await Promise.race([action(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
