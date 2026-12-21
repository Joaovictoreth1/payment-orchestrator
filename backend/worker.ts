export async function runWorkerRoutines(
  routines: Record<string, () => unknown>,
  log: (entry: { event: 'worker_routine_failed'; routine: string }) => void,
) {
  const results = await Promise.all(Object.entries(routines).map(async ([routine, run]) => {
    try {
      await run();
      return true;
    } catch {
      log({ event: 'worker_routine_failed', routine });
      return false;
    }
  }));
  return results.every(Boolean);
}

function singleFlight(work: () => Promise<unknown>) {
  let running: Promise<unknown> | undefined;
  return {
    tick() {
      running ??= Promise.resolve().then(work).finally(() => { running = undefined; });
      return running;
    },
    running: () => running,
  };
}

export function startWorker(...cycles: (() => Promise<unknown>)[]) {
  const workers = cycles.map(singleFlight);
  const timer = setInterval(() => {
    for (const worker of workers) void worker.tick();
  }, 1_000);
  return async () => {
    clearInterval(timer);
    await Promise.all(workers.map((worker) => worker.running()));
  };
}
