import type { CDPSession } from "puppeteer-core";
import { retryThroughHandover } from "./handover.ts";

const FORMAT = { format: "png" } as const;
const STALL_MS = 1000;

export interface ScreencastHandlers {
  frame(pngBase64: string): Promise<void>;
  fits(pngBase64: string): boolean;
  stalled(): void;
}

/**
 * Chrome now and then stops sending frames of the viewport's size while the page goes on drawing:
 * it sends none at all, or, after a new window, frames of the headless window's own size. Nothing
 * tells the first from a page that has not changed, so a stall is reported when no frame that fits
 * comes within STALL_MS of something pagecat did to the page, or of a frame that did not fit.
 */
export class Screencast {
  private readonly session: CDPSession;
  private readonly handlers: ScreencastHandlers;
  private handling = 0;
  private awaited = false;
  private check: ReturnType<typeof setTimeout> | null = null;
  private turn: Promise<void> = Promise.resolve();

  constructor(session: CDPSession, handlers: ScreencastHandlers) {
    this.session = session;
    this.handlers = handlers;
    session.on("Page.screencastFrame", ({ data, sessionId }) => {
      this.handling++;
      this.awaited = !handlers.fits(data);
      if (!this.awaited) this.cancelCheck();
      const done = () => {
        this.handling--;
        session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
        if (this.awaited) this.scheduleCheck();
      };
      handlers.frame(data).then(done, done);
    });
  }

  /** Stops first too: a restart can come before it, and Chrome refuses a start while the screencast runs. */
  start(): Promise<void> {
    return this.restart(async () => {});
  }

  /** Restarts go one at a time, and `between` failing still leaves the screencast running. */
  restart(between: () => Promise<void>): Promise<void> {
    return this.inTurn(async () => {
      await this.session.send("Page.stopScreencast");
      try {
        await between();
      } finally {
        await this.begin();
      }
    });
  }

  /** A frame should follow soon. Chrome sends only a few frames ahead of pagecat's acks, so the wait starts once pagecat has none in hand. */
  expectFrame(): void {
    this.awaited = true;
    this.scheduleCheck();
  }

  private scheduleCheck(): void {
    if (this.handling > 0) return;
    this.check ??= setTimeout(() => {
      this.check = null;
      this.awaited = false;
      this.handlers.stalled();
    }, STALL_MS).unref();
  }

  private cancelCheck(): void {
    if (this.check) clearTimeout(this.check);
    this.check = null;
  }

  private async begin(): Promise<void> {
    await retryThroughHandover(this.session, () => this.session.send("Page.startScreencast", FORMAT));
  }

  private inTurn(step: () => Promise<void>): Promise<void> {
    const run = this.turn.then(step);
    this.turn = run.catch(() => {});
    return run;
  }
}
