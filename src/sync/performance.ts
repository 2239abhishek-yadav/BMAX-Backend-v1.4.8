/** Bounded resource policy for incremental sync. Network work must remain outside SQLite transactions. */
export const SYNC_PERFORMANCE = Object.freeze({
  batchSize: 200,
  maxBatchBytes: 2 * 1024 * 1024,
  maxConcurrentTransfers: 2,
  requestTimeoutMs: 12_000,
  // Hard ceiling for one LAN request including retries. Must stay well below the
  // desktop UI's LAN wait time so an offline PC is reported as a clear error.
  lanTotalBudgetMs: 20_000,
  retryBaseMs: 500,
  retryCapMs: 30_000,
  maxRetries: 6,
  memoryWarningBytes: 256 * 1024 * 1024,
});

export function boundedBatchSize(requested?: number): number {
  const n = Number(requested ?? SYNC_PERFORMANCE.batchSize);
  if (!Number.isFinite(n)) return SYNC_PERFORMANCE.batchSize;
  return Math.max(1, Math.min(SYNC_PERFORMANCE.batchSize, Math.floor(n)));
}

/** Full-jitter exponential backoff prevents reconnecting clients from stampeding the server. */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const n = Math.max(0, Math.floor(attempt));
  const ceiling = Math.min(SYNC_PERFORMANCE.retryCapMs, SYNC_PERFORMANCE.retryBaseMs * (2 ** n));
  return Math.floor(Math.max(0, Math.min(0.999999, random())) * ceiling);
}

export function syncResourceSnapshot() {
  const memory = process.memoryUsage();
  return {
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    memoryPressure: memory.rss >= SYNC_PERFORMANCE.memoryWarningBytes,
    maxConcurrentTransfers: SYNC_PERFORMANCE.maxConcurrentTransfers,
  };
}

let activeTransfers = 0;
const transferWaiters: Array<() => void> = [];
/** Backpressure gate: at most two peer exchanges run at once per process. */
export async function runWithSyncPermit<T>(work: () => Promise<T>): Promise<T> {
  if (activeTransfers >= SYNC_PERFORMANCE.maxConcurrentTransfers) {
    await new Promise<void>(resolve => transferWaiters.push(resolve));
  }
  activeTransfers++;
  try { return await work(); }
  finally {
    activeTransfers = Math.max(0, activeTransfers - 1);
    const next = transferWaiters.shift();
    if (next) next();
  }
}
