/**
 * In-process FIFO async mutex keyed by string (match id, player id, or file path).
 * Keeps read-check-save sequences atomic in memory/file stores once storage calls await.
 */
export async function enqueueByKey<T>(
  queues: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>
): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  queues.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(key) === tail) {
      queues.delete(key);
    }
  }
}
