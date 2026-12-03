import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import type { CDPSession } from "puppeteer-core";
import { Screencast } from "../../src/screencast.ts";

class Deferred<T> {
  resolve!: (value: T) => void;
  readonly promise = new Promise<T>((resolve) => (this.resolve = resolve));
}

const STOP = "Page.stopScreencast";
const START = "Page.startScreencast";
const FITS = "fits";
const MISFITS = "misfits";

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function setup() {
  const sent: string[] = [];
  const failing = new Set<string>();
  const handled: Deferred<void>[] = [];
  let stalls = 0;
  let deliver: ((frame: { data: string; sessionId: number }) => void) | null = null;
  const session = {
    detached: false,
    on(event: string, handler: (frame: { data: string; sessionId: number }) => void) {
      if (event === "Page.screencastFrame") deliver = handler;
    },
    async send(method: string, params?: { sessionId?: number }) {
      sent.push(params?.sessionId === undefined ? method : `${method} ${params.sessionId}`);
      if (failing.delete(method)) throw new Error(`${method} failed`);
    },
  };
  const screencast = new Screencast(session as unknown as CDPSession, {
    frame: () => {
      const done = new Deferred<void>();
      handled.push(done);
      return done.promise;
    },
    fits: (png) => png === FITS,
    stalled: () => void stalls++,
  });
  const frame = (sessionId: number, data = FITS) => deliver!({ data, sessionId });
  return { screencast, sent, failing, handled, frame, stalls: () => stalls };
}

describe("Screencast", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  test("reports a stall once a second has passed without a frame since the first thing pagecat did to the page, and only once", () => {
    const t = setup();
    t.screencast.expectFrame();
    mock.timers.tick(600);
    t.screencast.expectFrame();
    mock.timers.tick(399);
    assert.equal(t.stalls(), 0);
    mock.timers.tick(1);
    assert.equal(t.stalls(), 1);
    mock.timers.tick(10000);
    assert.equal(t.stalls(), 1);
  });

  test("a frame within the second is enough, and is acked once handled", async () => {
    const t = setup();
    t.screencast.expectFrame();
    mock.timers.tick(500);
    t.frame(7);
    t.handled[0]!.resolve();
    await settle();
    mock.timers.tick(10000);
    assert.equal(t.stalls(), 0);
    assert.deepEqual(t.sent, ["Page.screencastFrameAck 7"]);
  });

  test("the second starts only once the frames pagecat is handling are done, since Chrome sends only a few ahead of the acks", async () => {
    const t = setup();
    t.frame(1);
    t.frame(2);
    t.screencast.expectFrame();
    mock.timers.tick(10000);
    t.handled[0]!.resolve();
    await settle();
    mock.timers.tick(10000);
    assert.equal(t.stalls(), 0);
    t.handled[1]!.resolve();
    await settle();
    mock.timers.tick(999);
    assert.equal(t.stalls(), 0);
    mock.timers.tick(1);
    assert.equal(t.stalls(), 1);
  });

  test("a frame of another size does not count, and starts the wait itself", async () => {
    const t = setup();
    t.frame(1, MISFITS);
    t.handled[0]!.resolve();
    await settle();
    mock.timers.tick(999);
    assert.equal(t.stalls(), 0);
    mock.timers.tick(1);
    assert.equal(t.stalls(), 1);

    t.frame(2, MISFITS);
    t.handled[1]!.resolve();
    await settle();
    mock.timers.tick(500);
    t.frame(3);
    mock.timers.tick(10000);
    assert.equal(t.stalls(), 1);
  });

  test("restarts go one at a time, as Chrome refuses a second start", async () => {
    const t = setup();
    const between = new Deferred<void>();
    const first = t.screencast.restart(() => between.promise);
    const second = t.screencast.restart(async () => {});
    await settle();
    assert.deepEqual(t.sent, [STOP]);
    between.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(t.sent, [STOP, START, STOP, START]);
  });

  test("the first start stops the screencast too, so it can follow a restart that came first", async () => {
    const t = setup();
    const between = new Deferred<void>();
    const restart = t.screencast.restart(() => between.promise);
    const start = t.screencast.start();
    between.resolve();
    await Promise.all([restart, start]);
    assert.deepEqual(t.sent, [STOP, START, STOP, START]);
  });

  test("a restart whose step in between fails still starts the screencast, and fails", async () => {
    const t = setup();
    await assert.rejects(t.screencast.restart(() => Promise.reject(new Error("viewport"))), { message: "viewport" });
    assert.deepEqual(t.sent, [STOP, START]);
  });

  test("a restart that fails leaves the next one to run", async () => {
    const t = setup();
    t.failing.add(STOP);
    const failed = t.screencast.restart(async () => {});
    const next = t.screencast.restart(async () => {});
    await assert.rejects(failed, { message: `${STOP} failed` });
    await next;
    assert.deepEqual(t.sent, [STOP, STOP, START]);
  });
});
