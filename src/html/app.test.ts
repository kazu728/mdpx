import { describe, expect, test } from "bun:test";
import type { ScreenSize } from "../geometry.ts";
import { Term, type Key } from "../term.ts";
import { HtmlApp, htmlKeys, type ScreencastPage } from "./app.ts";
import { resolveFrameGeometry, type FrameGeometry } from "./geometry.ts";
import type { PageEvents } from "./page.ts";
import { fakePng } from "./test-png.ts";

const ESC = "\x1b";
const CELL = { cellWpx: 14, cellHpx: 31 };

describe("htmlKeys", () => {
  test("only Ctrl-C quits; letters, Space and arrows stay with the page", () => {
    const term = new Term(htmlKeys);
    const keys: Key[] = [];
    term.onKey((k) => keys.push(k));
    const feed = (term as unknown as { feed(b: Buffer): void }).feed.bind(term);
    feed(Buffer.from(`qtgG \x04\x15${ESC}[A${ESC}OB`, "latin1"));
    expect(keys).toEqual([]);
    feed(Buffer.from("\x03", "latin1"));
    expect(keys).toEqual([{ type: "quit" }]);
  });
});

class Deferred<T> {
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;
  readonly promise = new Promise<T>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
}

function setup(screen: ScreenSize = { cols: 104, rows: 33 }) {
  const state = { screen, shuttingDown: false };
  const writes: string[] = [];
  const frames: string[] = [];
  const opened = new Deferred<ScreencastPage>();
  const resizes: { geometry: FrameGeometry; done: Deferred<void> }[] = [];
  const failures: unknown[] = [];
  let events: PageEvents | null = null;
  let openedAt: FrameGeometry | null = null;
  const app = new HtmlApp({
    term: {
      size: () => state.screen,
      write: (s) => void writes.push(s),
      writeAndWait: async (s) => void frames.push(s),
    },
    cell: CELL,
    filename: "page.html",
    frameBytes: null,
    open: (geometry, e) => {
      openedAt = geometry;
      events = e;
      return opened.promise;
    },
    isShuttingDown: () => state.shuttingDown,
    fail: (e) => {
      failures.push(e);
      return new Promise<never>(() => {});
    },
  });
  const page: ScreencastPage = {
    resize: (geometry) => {
      const done = new Deferred<void>();
      resizes.push({ geometry, done });
      return done.promise;
    },
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const resize = (next: ScreenSize) => {
    state.screen = next;
    app.resize(CELL);
  };
  return { app, state, writes, frames, opened, page, resizes, failures, settle, resize, events: () => events!, openedAt: () => openedAt! };
}

describe("HtmlApp", () => {
  test("opens the page at the measured size and shows the file name on the last row", () => {
    const t = setup();
    expect(t.openedAt()).toEqual(resolveFrameGeometry({ cols: 104, rows: 33 }, CELL, 2, null));
    expect(t.writes.join("")).toContain(`${ESC}[33;1H${ESC}[7mpage.html`);
  });

  test("a frame reaches the terminal only if it fits and is new, and every frame is released back", async () => {
    const t = setup();
    const g = t.openedAt();
    const fits = fakePng(g.widthPx, g.heightPx, "a");
    await t.events().frame(fakePng(g.widthPx + 2, g.heightPx, "a"));
    await t.events().frame(fits);
    await t.events().frame(fits);
    await t.events().frame(fakePng(g.widthPx, g.heightPx, "b"));
    expect(t.frames).toHaveLength(2);
    t.state.shuttingDown = true;
    await t.events().frame(fakePng(g.widthPx, g.heightPx, "c"));
    expect(t.frames).toHaveLength(2);
  });

  test("a stopped navigation is named on the status line", () => {
    const t = setup();
    t.events().blocked("https://example.com/");
    expect(t.writes.at(-1)).toContain("page.html  blocked https://example.com/");
  });

  test("a dialog is named on the status line by its type and its text, on one line and without control characters", () => {
    const t = setup();
    t.events().dialog("confirm", `Delete\n\t${ESC}[31mall\u009b2J?\r\n`);
    const line = t.writes.at(-1)!;
    expect(line).toContain(`${ESC}[7mpage.html  confirm: Delete ?[31mall?2J? `);
    expect(line).not.toMatch(/[\t\n\r\u0080-\u009f]|\x1b\[31m/);
    t.events().dialog("beforeunload", "");
    expect(t.writes.at(-1)).toContain(`${ESC}[7mpage.html  beforeunload `);
  });

  test("a long dialog text is cut at the width of the pane", () => {
    const t = setup({ cols: 30, rows: 33 });
    t.events().dialog("alert", "x".repeat(100));
    expect(t.writes.at(-1)).toEndWith(`${ESC}[7mpage.html  alert: ${"x".repeat(12)}${ESC}[0m`);
  });

  test("the status line names the file on display once the page moves to another", () => {
    const t = setup();
    t.events().navigated("file:///tmp/out/next%20step.html");
    expect(t.writes.at(-1)).toContain(`${ESC}[7mnext step.html `);
    t.events().navigated("about:blank");
    expect(t.writes.at(-1)).toContain(`${ESC}[7mabout:blank `);
  });

  test("resizes made while the page opens are applied once, at the latest size", async () => {
    const t = setup();
    t.resize({ cols: 90, rows: 30 });
    t.resize({ cols: 80, rows: 25 });
    expect(t.writes.at(-1)).toStartWith(`${ESC}[2J${ESC}[25;1H`);
    t.opened.resolve(t.page);
    await t.settle();
    expect(t.resizes.map((r) => [r.geometry.cols, r.geometry.rows])).toEqual([[80, 24]]);
  });

  test("a resize during a restart is applied after it, even back to the size before", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    const first = t.openedAt();
    t.resize({ cols: 80, rows: 25 });
    await t.settle();
    t.resize({ cols: 104, rows: 33 });
    t.resizes[0]!.done.resolve();
    await t.settle();
    expect(t.resizes.map((r) => r.geometry)).toEqual([resolveFrameGeometry({ cols: 80, rows: 25 }, CELL, 2, null), first]);
    await t.events().frame(fakePng(first.widthPx, first.heightPx, "a"));
    expect(t.frames).toHaveLength(1);
  });

  test("a resize that keeps the image's size restarts nothing and only moves the status line", async () => {
    const t = setup({ cols: 104, rows: 33 });
    t.opened.resolve(t.page);
    t.resize({ cols: 104, rows: 34 });
    await t.settle();
    expect(t.resizes).toEqual([]);
    expect(t.writes.at(-1)).toStartWith(`${ESC}[33;1H${ESC}[J${ESC}[34;1H${ESC}[7mpage.html`);
  });

  test("a page that fails to open or resize ends the session", async () => {
    const t = setup();
    t.opened.reject(new Error("net::ERR_FILE_NOT_FOUND"));
    await t.settle();
    expect(t.failures).toEqual([new Error("net::ERR_FILE_NOT_FOUND")]);
  });
});
