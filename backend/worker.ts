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

export function startWorker(work: () => Promise<unknown>, sendMail: () => Promise<unknown>) {
  const operations = singleFlight(work);
  const mail = singleFlight(sendMail);
  const timer = setInterval(() => {
    void operations.tick();
    void mail.tick();
  }, 1_000);
  return async () => {
    clearInterval(timer);
    await Promise.all([operations.running(), mail.running()]);
  };
}
