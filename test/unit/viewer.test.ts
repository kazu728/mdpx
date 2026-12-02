import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";
import { fakePng } from "../support/fake-png.ts";
import { FakeTerminal } from "../support/fake-terminal.ts";
import { resolveFrameGeometry, type FrameGeometry, type ScreenSize } from "../../src/geometry.ts";
import type { KeyEvent, MouseEvent } from "../../src/input.ts";
import type { PageEvents } from "../../src/page.ts";
import { Terminal } from "../../src/terminal.ts";
import { FrameGate, Viewer, type ViewedPage } from "../../src/viewer.ts";

const ESC = "\x1b";
const CELL = { cellWpx: 14, cellHpx: 31 };
const PATH = "/tmp/out/page.html";

const G = resolveFrameGeometry({ cols: 104, rows: 33 }, CELL, 2, null);
const SMALLER = resolveFrameGeometry({ cols: 80, rows: 25 }, CELL, 2, null);

describe("FrameGate", () => {
  test("sends only frames the size of the image, and never the same frame twice in a row", () => {
    const gate = new FrameGate(G);
    const a = fakePng(G.widthPx, G.heightPx, "a");
    const b = fakePng(G.widthPx, G.heightPx, "b");
    assert.equal(gate.accept(fakePng(G.widthPx, G.heightPx - 1, "a")), false);
    assert.equal(gate.accept(fakePng(G.widthPx / 2, G.heightPx / 2, "a")), false);
    assert.equal(gate.accept(a), true);
    assert.equal(gate.accept(a), false);
    assert.equal(gate.accept(b), true);
    assert.equal(gate.accept(a), true);
  });

  test("after a resize, frames of the old size are dropped and the first new one is sent even if it repeats", () => {
    const gate = new FrameGate(G);
    const old = fakePng(G.widthPx, G.heightPx, "a");
    assert.equal(gate.accept(old), true);
    gate.expect(SMALLER);
    assert.equal(gate.accept(old), false);
    const fresh = fakePng(SMALLER.widthPx, SMALLER.heightPx, "a");
    assert.equal(gate.accept(fresh), true);
    assert.equal(gate.accept(fresh), false);
    gate.expect(SMALLER);
    assert.equal(gate.accept(fresh), true);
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

function setup({
  screen = { cols: 104, rows: 33 } as ScreenSize,
  path = PATH,
  quitKeys = "\x03",
}: { screen?: ScreenSize; path?: string; quitKeys?: string } = {}) {
  const state = { screen, shuttingDown: false };
  const writes: string[] = [];
  const frames: string[] = [];
  const opened = new Deferred<ViewedPage>();
  const resizes: { geometry: FrameGeometry; done: Deferred<void> }[] = [];
  const input: (MouseEvent | KeyEvent)[] = [];
  const reloads: Deferred<void>[] = [];
  const failures: unknown[] = [];
  let events: PageEvents | null = null;
  let openedAt: FrameGeometry | null = null;
  const viewer = new Viewer({
    terminal: {
      quitKeys,
      size: () => state.screen,
      write: (s) => void writes.push(s),
      writeAndWait: async (s) => void frames.push(s),
    },
    cell: CELL,
    path,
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
  const page: ViewedPage = {
    resize: (geometry) => {
      const done = new Deferred<void>();
      resizes.push({ geometry, done });
      return done.promise;
    },
    mouse: async (event) => void input.push(event),
    key: async (event) => void input.push(event),
    reload: () => {
      const done = new Deferred<void>();
      reloads.push(done);
      return done.promise;
    },
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const resize = (next: ScreenSize) => {
    state.screen = next;
    viewer.resize(CELL);
  };
  const type = (s: string) => {
    const fake = new FakeTerminal();
    const terminal = new Terminal(quitKeys, fake.stdin, fake.stdout);
    terminal.enableInput();
    terminal.onInput((input) => viewer.input(input));
    fake.type(s);
  };
  return {
    viewer,
    state,
    writes,
    frames,
    opened,
    page,
    resizes,
    input,
    reloads,
    failures,
    settle,
    resize,
    type,
    events: () => events!,
    openedAt: () => openedAt!,
  };
}

describe("Viewer", () => {
  test("opens the page at the measured size and shows the file name on the last row", () => {
    const t = setup();
    assert.deepEqual(t.openedAt(), resolveFrameGeometry({ cols: 104, rows: 33 }, CELL, 2, null));
    assert.ok(t.writes.join("").includes(`${ESC}[33;1H${ESC}[7mpage.html`));
  });

  test("a frame reaches the terminal only if it fits and is new, and every frame is released back", async () => {
    const t = setup();
    const g = t.openedAt();
    const fits = fakePng(g.widthPx, g.heightPx, "a");
    await t.events().frame(fakePng(g.widthPx + 2, g.heightPx, "a"));
    await t.events().frame(fits);
    await t.events().frame(fits);
    await t.events().frame(fakePng(g.widthPx, g.heightPx, "b"));
    assert.equal(t.frames.length, 2);
    t.state.shuttingDown = true;
    await t.events().frame(fakePng(g.widthPx, g.heightPx, "c"));
    assert.equal(t.frames.length, 2);
  });

  test("a stopped navigation is named on the status line, a file by its path from the one on display", () => {
    const t = setup();
    for (const [url, name] of [
      ["https://example.com/", "https://example.com/"],
      ["file:///tmp/out/a%20b.txt?x#y", "a b.txt"],
      ["file:///tmp/other.txt", "../other.txt"],
      ["file:///tmp/out/", "."],
      ["file://otherhost/x", "file://otherhost/x"],
    ] as const) {
      t.events().blocked(url);
      assert.ok(t.writes.at(-1)!.includes(`page.html  blocked ${name} `), name);
    }
  });

  test("the status line names every key that quits", () => {
    for (const [quitKeys, hint] of [
      ["\x03", " Ctrl-C:quit"],
      ["\x03q", " Ctrl-C/q:quit"],
    ] as const) {
      assert.ok(setup({ quitKeys }).writes.at(-1)!.endsWith(`${hint}${ESC}[0m`));
    }
  });

  test("a dialog is named on the status line by its type and its text, on one line and without control characters", () => {
    const t = setup();
    t.events().dialog("confirm", `Delete\n\t${ESC}[31mall\u009b2J?\r\n`);
    const line = t.writes.at(-1)!;
    assert.ok(line.includes(`${ESC}[7mpage.html  confirm: Delete ?[31mall?2J? `));
    assert.doesNotMatch(line, /[\t\n\r\u0080-\u009f]|\x1b\[31m/);
    t.events().dialog("beforeunload", "");
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mpage.html  beforeunload `));
  });

  test("a long dialog text is cut at the width of the pane", () => {
    const t = setup({ screen: { cols: 30, rows: 33 } });
    t.events().dialog("alert", "x".repeat(100));
    assert.ok(t.writes.at(-1)!.endsWith(`${ESC}[7mpage.html  alert: ${"x".repeat(12)}${ESC}[0m`));
  });

  test("the status line names the file on display once the page moves to another", () => {
    const t = setup();
    t.events().navigated("file:///tmp/out/next%20step.html");
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mnext step.html `));
    t.events().navigated("about:blank");
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mabout:blank `));
  });

  test("resizes made while the page opens are applied once, at the latest size", async () => {
    const t = setup();
    t.resize({ cols: 90, rows: 30 });
    t.resize({ cols: 80, rows: 25 });
    assert.ok(t.writes.at(-1)!.startsWith(`${ESC}[2J${ESC}[25;1H`));
    t.opened.resolve(t.page);
    await t.settle();
    assert.deepEqual(t.resizes.map((r) => [r.geometry.cols, r.geometry.rows]), [[80, 24]]);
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
    assert.deepEqual(t.resizes.map((r) => r.geometry), [resolveFrameGeometry({ cols: 80, rows: 25 }, CELL, 2, null), first]);
    await t.events().frame(fakePng(first.widthPx, first.heightPx, "a"));
    assert.equal(t.frames.length, 1);
  });

  test("a resize that keeps the image's size restarts nothing and only moves the status line", async () => {
    const t = setup({ screen: { cols: 104, rows: 33 } });
    t.opened.resolve(t.page);
    t.resize({ cols: 104, rows: 34 });
    await t.settle();
    assert.deepEqual(t.resizes, []);
    assert.ok(t.writes.at(-1)!.startsWith(`${ESC}[33;1H${ESC}[J${ESC}[34;1H${ESC}[7mpage.html`));
  });

  test("keys and clicks go to the page once it is open, the click in CSS px", async () => {
    const t = setup();
    t.type(`a${ESC}[<0;100;60M`);
    t.opened.resolve(t.page);
    await t.settle();
    t.type(`b\r${ESC}[<0;100;60M${ESC}[<0;100;60m`);
    assert.deepEqual(t.input, [
      { type: "keyDown", key: "b", text: "b" },
      { type: "keyUp", key: "b" },
      { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
      { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
      { type: "mousePressed", x: 50, y: 30, button: "left", buttons: 1, clickCount: 1 },
      { type: "mouseMoved", x: 50, y: 30, button: "left", buttons: 1 },
      { type: "mouseReleased", x: 50, y: 30, button: "left", buttons: 0, clickCount: 1 },
    ]);
  });

  test("the status line says follow while the page follows the end, until the page moves to another document", () => {
    const t = setup({ path: "/tmp/docs/README.md" });
    t.events().following(true);
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mREADME.md  follow `));
    t.events().following(false);
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mREADME.md `));
    assert.ok(!t.writes.at(-1)!.includes("follow"));
    t.events().following(true);
    t.events().navigated("file:///tmp/docs/guide.html");
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mguide.html `));
    assert.ok(!t.writes.at(-1)!.includes("follow"));
  });

  test("the wheel scrolls by the cell size of the latest resize", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const t = setup();
      t.opened.resolve(t.page);
      await Promise.resolve();
      t.viewer.resize({ cellWpx: 10, cellHpx: 20 });
      t.type(`${ESC}[<65;10;10M`);
      mock.timers.tick(16);
      assert.deepEqual(t.input, [{ type: "mouseWheel", x: 5, y: 5, deltaX: 0, deltaY: 10 }]);
    } finally {
      mock.timers.reset();
    }
  });

  test("saves made while the page opens reload it once it has opened", async () => {
    const t = setup();
    t.viewer.fileChanged();
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 0);
    t.opened.resolve(t.page);
    await t.settle();
    assert.equal(t.reloads.length, 1);
  });

  test("saves made during a reload reload the page once more after it", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    t.viewer.fileChanged();
    await t.settle();
    t.viewer.fileChanged();
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 1);
    t.reloads[0]!.resolve();
    await t.settle();
    assert.equal(t.reloads.length, 2);
  });

  test("a save waits for a resize in progress", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    t.resize({ cols: 80, rows: 25 });
    await t.settle();
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 0);
    t.resizes[0]!.done.resolve();
    await t.settle();
    assert.equal(t.reloads.length, 1);
  });

  test("a save reloads the page only while it shows the watched file", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    t.events().navigated("file:///tmp/out/next.html");
    t.viewer.fileChanged();
    await t.settle();
    t.events().navigated("file:///tmp/other/page.html");
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 0);
    t.events().navigated("file:///tmp/out/page.html?step=2");
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 1);
  });

  test("a page that fails to open or resize ends the session", async () => {
    const t = setup();
    t.opened.reject(new Error("net::ERR_FILE_NOT_FOUND"));
    await t.settle();
    assert.deepEqual(t.failures, [new Error("net::ERR_FILE_NOT_FOUND")]);
  });
});
