export async function register(): Promise<void> {
  // Without a database there is no Ranked, and the build has no reason to connect to one.
  if (process.env.NEXT_RUNTIME !== "nodejs" || !process.env.DATABASE_URL?.trim()) return;
  const { startRankedWeekJob } = await import("./server/ranked/weekJob");
  startRankedWeekJob();
}
