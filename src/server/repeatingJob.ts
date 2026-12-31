const holder = globalThis as unknown as {
  __shoozJobs?: Map<string, symbol>;
  __shoozRuns?: Map<string, Promise<void>>;
};

export interface RepeatingJob {
  readonly name: string;
  readonly firstMs: number;
  readonly everyMs: number;
  /** Must handle its own errors in words; an error that escapes is logged and the job goes on. */
  readonly run: () => Promise<void>;
}

/** Runs a job while the server runs, one run at a time. */
export function startRepeatingJob({ name, firstMs, everyMs, run }: RepeatingJob): void {
  // A second start, for example after a hot reload, takes over from the first.
  const mine = Symbol(name);
  const jobs = (holder.__shoozJobs ??= new Map());
  const runs = (holder.__shoozRuns ??= new Map());
  jobs.set(name, mine);
  const plan = (delayMs: number) => {
    const timer = setTimeout(() => {
      if (jobs.get(name) !== mine) return;
      // The job that this one took over from may still be in the middle of a run.
      runs.set(name, (runs.get(name) ?? Promise.resolve()).then(turn));
    }, delayMs);
    // The timer alone must not keep a stopping server alive.
    timer.unref();
  };
  const turn = async () => {
    try {
      await run();
    } catch (error) {
      console.error(`${name} failed.`, error);
    }
    plan(everyMs);
  };
  plan(firstMs);
}
