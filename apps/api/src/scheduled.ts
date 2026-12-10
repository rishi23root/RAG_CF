/** Cron entry (deletion sweeper every 15 min, source auto-sync daily). Logs ids and counts only. */
export async function scheduled(
  controller: ScheduledController,
  _env: CloudflareEnv,
  _ctx: ExecutionContext,
): Promise<void> {
  console.log(JSON.stringify({ event: "scheduled", cron: controller.cron, at: controller.scheduledTime }));
}
