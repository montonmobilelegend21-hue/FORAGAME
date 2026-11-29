import type { Client } from "discord.js";
import { deliverPendingNews } from "../discord-delivery/service.js";
import { fetchEnabledNewsSources } from "./service.js";

const intervalMs = 15 * 60 * 1000;
let interval: NodeJS.Timeout | undefined;
let activeCycle: Promise<void> | undefined;

function runCycleIfIdle(client: Client): void {
  if (activeCycle) {
    console.warn("[RSS] Previous fetch cycle is still running; skipping this cycle.");
    return;
  }

  activeCycle = (async () => {
    await fetchEnabledNewsSources();
    await deliverPendingNews(client);
  })()
    .catch((error: unknown) => {
      const label = error instanceof Error ? error.name : "UnknownError";
      console.error(`[RSS] Fetch cycle failed (${label}).`);
    })
    .finally(() => {
      activeCycle = undefined;
    });
}

export function startRssFetcherScheduler(client: Client): void {
  if (interval) {
    console.warn("[RSS] Scheduler is already started.");
    return;
  }

  console.log("[RSS] Scheduler started (every 15 minutes).");
  runCycleIfIdle(client);
  interval = setInterval(() => runCycleIfIdle(client), intervalMs);
}

export async function stopRssFetcherScheduler(): Promise<void> {
  if (interval) {
    clearInterval(interval);
    interval = undefined;
  }

  if (activeCycle) {
    console.log("[RSS] Waiting for active fetch cycle to finish...");
    await activeCycle;
  }

  console.log("[RSS] Scheduler stopped.");
}
