/** Resolves once the process is asked to end and `stop` has run: whether it ran without an error. */
export function untilStopped(stop: () => Promise<unknown>): Promise<boolean> {
  return new Promise((resolve) => {
    const end = () => {
      process.off("SIGINT", end);
      process.off("SIGTERM", end);
      void stop().then(() => resolve(true), () => resolve(false));
    };
    process.once("SIGINT", end);
    process.once("SIGTERM", end);
  });
}
