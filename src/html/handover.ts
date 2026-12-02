import { setTimeout as sleep } from "node:timers/promises";
import type { CDPSession } from "puppeteer-core";

const RETRY_MS = 10;
const RETRY_MAX_MS = 1000;

/**
 * Chrome refuses some commands while a navigation hands the page over to the next document, and
 * nothing marks the end of that: Page.frameNavigated can arrive first. So the command is tried
 * again until Chrome takes it or the page is gone.
 */
export async function retryThroughHandover<T>(session: CDPSession, send: () => Promise<T>): Promise<T | null> {
  for (let wait = RETRY_MS; !session.detached; wait = Math.min(2 * wait, RETRY_MAX_MS)) {
    try {
      return await send();
    } catch {
      await sleep(wait);
    }
  }
  return null;
}
