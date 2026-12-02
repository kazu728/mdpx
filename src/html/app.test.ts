import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import type { ScreenSize } from "../geometry.ts";
import { deleteAll } from "../kitty.ts";
import type { ScrollDelta } from "../scheduler.ts";
import { Term, type Controls, type Key } from "../term.ts";
import type { Theme } from "../theme.ts";
import { HtmlApp, htmlControls, type ScreencastEvents, type ScreencastPage } from "./app.ts";
import { resolveFrameGeometry, type FrameGeometry } from "./geometry.ts";
import type { KeyEvent, MouseEvent } from "./input.ts";
import { markdownScreencastControls } from "./markdown.ts";
import { fakePng } from "./test-png.ts";

const ESC = "\x1b";
const CELL = { cellWpx: 14, cellHpx: 31 };
const PATH = "/tmp/out/page.html";

describe("htmlControls", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    Reflect.deleteProperty(process.stdin, "setRawMode");
  });

  test("Ctrl-C quits and t is the theme key; every other key and mouse report is input for the page", () => {
    const term = new Term(htmlControls);
    const keys: Key[] = [];
    term.onKey((k) => keys.push(k));
    const feed = (term as unknown as { feed(b: Buffer): void }).feed.bind(term);
    feed(Buffer.from(`qt ${ESC}[A${ESC}[<0;1;2M\x03`));
    expect(keys).toEqual([
      { type: "input", input: { type: "char", char: "q" } },
      { type: "theme" },
      { type: "input", input: { type: "char", char: " " } },
      { type: "input", input: { type: "sequence", params: "", final: "A" } },
      { type: "input", input: { type: "sequence", params: "<0;1;2", final: "M" } },
      { type: "quit" },
    ]);
  });

  test("the mouse reports every move in pixels while the page is shown, and alternate scroll stays off", () => {
    const written: string[] = [];
    spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    Object.defineProperty(process.stdin, "setRawMode", { value: () => process.stdin, configurable: true });
    const term = new Term(htmlControls);
    term.enterAltScreen();
    expect(written.join("")).toBe(`${ESC}[?1049h${ESC}[?1003h${ESC}[?1006h${ESC}[?1016h${ESC}[?25l${ESC}[2J`);
    written.length = 0;
    term.restore();
    expect(written.join("")).toBe(`${deleteAll()}${ESC}[?25h${ESC}[?1016l${ESC}[?1006l${ESC}[?1003l${ESC}[?1049l`);
  });
});

describe("markdownScreencastControls", () => {
  test("q and Ctrl-C quit, t is the theme key, and Space, Ctrl-D, Ctrl-U, g and G scroll; other keys and mouse reports are input for the page", () => {
    const term = new Term(markdownScreencastControls);
    const keys: Key[] = [];
    term.onKey((k) => keys.push(k));
    (term as unknown as { feed(b: Buffer): void }).feed(Buffer.from(`q\x03t \x04\x15gGa${ESC}[B${ESC}[<0;1;2M`));
    expect(keys).toEqual([
      { type: "quit" },
      { type: "quit" },
      { type: "theme" },
      { type: "scroll", delta: { kind: "halfpage", dir: 1 } },
      { type: "scroll", delta: { kind: "halfpage", dir: 1 } },
      { type: "scroll", delta: { kind: "halfpage", dir: -1 } },
      { type: "scroll", delta: { kind: "top" } },
      { type: "scroll", delta: { kind: "bottom" } },
      { type: "input", input: { type: "char", char: "a" } },
      { type: "input", input: { type: "sequence", params: "", final: "B" } },
      { type: "input", input: { type: "sequence", params: "<0;1;2", final: "M" } },
    ]);
    expect(markdownScreencastControls.modes).toEqual(htmlControls.modes);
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
  pagePath = path,
  controls = htmlControls,
}: { screen?: ScreenSize; path?: string; pagePath?: string; controls?: Controls } = {}) {
  const state = { screen, shuttingDown: false };
  const writes: string[] = [];
  const frames: string[] = [];
  const opened = new Deferred<ScreencastPage>();
  const resizes: { geometry: FrameGeometry; done: Deferred<void> }[] = [];
  const input: (MouseEvent | KeyEvent | Theme | ScrollDelta)[] = [];
  const reloads: Deferred<void>[] = [];
  const failures: unknown[] = [];
  const answers: Deferred<boolean>[] = [];
  let events: ScreencastEvents | null = null;
  let openedAt: FrameGeometry | null = null;
  let openedTheme: Theme | null = null;
  const app = new HtmlApp({
    term: {
      size: () => state.screen,
      write: (s) => void writes.push(s),
      writeAndWait: async (s) => void frames.push(s),
    },
    cell: CELL,
    path,
    pagePath,
    frameBytes: null,
    open: (geometry, theme, e) => {
      openedAt = geometry;
      openedTheme = theme;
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
    setTheme: async (theme) => void input.push(theme),
    takesText: () => {
      const answer = new Deferred<boolean>();
      answers.push(answer);
      return answer.promise;
    },
    mouse: async (event) => void input.push(event),
    key: async (event) => void input.push(event),
    scroll: async (delta) => void input.push(delta),
    reload: () => {
      const done = new Deferred<void>();
      reloads.push(done);
      return done.promise;
    },
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const resize = (next: ScreenSize) => {
    state.screen = next;
    app.resize(CELL);
  };
  const type = (s: string) => {
    const term = new Term(controls);
    term.onKey((k) => app.key(k));
    (term as unknown as { feed(b: Buffer): void }).feed(Buffer.from(s));
  };
  return {
    app,
    state,
    writes,
    frames,
    opened,
    page,
    resizes,
    input,
    reloads,
    failures,
    answers,
    settle,
    resize,
    type,
    events: () => events!,
    openedAt: () => openedAt!,
    openedTheme: () => openedTheme!,
  };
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
    const t = setup({ screen: { cols: 30, rows: 33 } });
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
    const t = setup({ screen: { cols: 104, rows: 33 } });
    t.opened.resolve(t.page);
    t.resize({ cols: 104, rows: 34 });
    await t.settle();
    expect(t.resizes).toEqual([]);
    expect(t.writes.at(-1)).toStartWith(`${ESC}[33;1H${ESC}[J${ESC}[34;1H${ESC}[7mpage.html`);
  });

  test("keys and clicks go to the page once it is open, the click in CSS px", async () => {
    const t = setup();
    t.type(`a${ESC}[<0;100;60M`);
    t.opened.resolve(t.page);
    await t.settle();
    t.type(`b\r${ESC}[<0;100;60M${ESC}[<0;100;60m`);
    expect(t.input).toEqual([
      { type: "keyDown", key: "b", text: "b" },
      { type: "keyUp", key: "b" },
      { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
      { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
      { type: "mousePressed", x: 50, y: 30, button: "left", buttons: 1, clickCount: 1 },
      { type: "mouseMoved", x: 50, y: 30, button: "left", buttons: 1 },
      { type: "mouseReleased", x: 50, y: 30, button: "left", buttons: 0, clickCount: 1 },
    ]);
  });

  test("t switches the page's color scheme from light, but is typed while the page takes text", async () => {
    const t = setup();
    expect(t.openedTheme()).toBe("light");
    t.opened.resolve(t.page);
    await t.settle();
    for (const takesText of [false, true, false]) {
      t.type("t");
      await t.settle();
      t.answers.at(-1)!.resolve(takesText);
      await t.settle();
    }
    expect(t.input).toEqual([
      "dark",
      { type: "keyDown", key: "t", text: "t" },
      { type: "keyUp", key: "t" },
      "light",
    ]);
  });

  test("t asks once the input before it has landed, and the input after it waits for the answer", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    await t.settle();
    const landed = new Deferred<void>();
    const key = t.page.key;
    t.page.key = (event) => (event.type === "keyUp" ? landed.promise : key(event));
    t.type(`a${ESC}[<0;100;60M`);
    t.type(`t${ESC}[<0;100;60mb`);
    expect(t.input.map((e) => (typeof e === "string" || "kind" in e ? e : e.type))).toEqual(["keyDown", "mousePressed"]);
    await t.settle();
    expect(t.answers).toEqual([]);
    landed.resolve();
    await t.settle();
    expect(t.answers).toHaveLength(1);
    t.answers[0]!.resolve(false);
    await t.settle();
    expect(t.input.slice(2)).toEqual([
      "dark",
      { type: "mouseMoved", x: 50, y: 30, button: "left", buttons: 1 },
      { type: "mouseReleased", x: 50, y: 30, button: "left", buttons: 0, clickCount: 1 },
      { type: "keyDown", key: "b", text: "b" },
    ]);
  });

  test("a scroll key reaches the page once the input before it has landed, and the input after it waits", async () => {
    const t = setup({ controls: markdownScreencastControls });
    t.opened.resolve(t.page);
    await t.settle();
    const landed = new Deferred<void>();
    const key = t.page.key;
    t.page.key = (event) => (event.type === "keyUp" ? landed.promise : key(event));
    t.type("aGb");
    await t.settle();
    expect(t.input).toEqual([{ type: "keyDown", key: "a", text: "a" }]);
    landed.resolve();
    await t.settle();
    expect(t.input.slice(1)).toEqual([{ kind: "bottom" }, { type: "keyDown", key: "b", text: "b" }]);
  });

  test("the status line says follow while the page follows the end, until the page moves to another document", () => {
    const t = setup({ path: "/tmp/docs/README.md", pagePath: "/tmp/out/shell.html" });
    t.events().following(true);
    expect(t.writes.at(-1)).toContain(`${ESC}[7mREADME.md  follow `);
    t.events().following(false);
    expect(t.writes.at(-1)).toContain(`${ESC}[7mREADME.md `);
    expect(t.writes.at(-1)).not.toContain("follow");
    t.events().following(true);
    t.events().navigated("file:///tmp/docs/guide.html");
    expect(t.writes.at(-1)).toContain(`${ESC}[7mguide.html `);
    expect(t.writes.at(-1)).not.toContain("follow");
  });

  test("the wheel scrolls by the cell size of the latest resize", async () => {
    jest.useFakeTimers();
    try {
      const t = setup();
      t.opened.resolve(t.page);
      await Promise.resolve();
      t.app.resize({ cellWpx: 10, cellHpx: 20 });
      t.type(`${ESC}[<65;10;10M`);
      jest.advanceTimersByTime(16);
      expect(t.input).toEqual([{ type: "mouseWheel", x: 5, y: 5, deltaX: 0, deltaY: 10 }]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("saves made while the page opens reload it once it has opened", async () => {
    const t = setup();
    t.app.fileChanged();
    t.app.fileChanged();
    await t.settle();
    expect(t.reloads).toHaveLength(0);
    t.opened.resolve(t.page);
    await t.settle();
    expect(t.reloads).toHaveLength(1);
  });

  test("saves made during a reload reload the page once more after it", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    t.app.fileChanged();
    await t.settle();
    t.app.fileChanged();
    t.app.fileChanged();
    await t.settle();
    expect(t.reloads).toHaveLength(1);
    t.reloads[0]!.resolve();
    await t.settle();
    expect(t.reloads).toHaveLength(2);
  });

  test("a save waits for a resize in progress", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    t.resize({ cols: 80, rows: 25 });
    await t.settle();
    t.app.fileChanged();
    await t.settle();
    expect(t.reloads).toHaveLength(0);
    t.resizes[0]!.done.resolve();
    await t.settle();
    expect(t.reloads).toHaveLength(1);
  });

  test("a save reloads the page only while it shows the watched file", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    t.events().navigated("file:///tmp/out/next.html");
    t.app.fileChanged();
    await t.settle();
    t.events().navigated("file:///tmp/other/page.html");
    t.app.fileChanged();
    await t.settle();
    expect(t.reloads).toHaveLength(0);
    t.events().navigated("file:///tmp/out/page.html?step=2");
    t.app.fileChanged();
    await t.settle();
    expect(t.reloads).toHaveLength(1);
  });

  test("a file shown through a page of its own is named on the status line, and its saves reach the page while it shows that page", async () => {
    const t = setup({ path: "/tmp/docs/README.md", pagePath: "/tmp/out/shell.html" });
    expect(t.writes.join("")).toContain(`${ESC}[7mREADME.md `);
    t.opened.resolve(t.page);
    t.events().navigated("file:///tmp/out/shell.html");
    expect(t.writes.at(-1)).toContain(`${ESC}[7mREADME.md `);
    t.app.fileChanged();
    await t.settle();
    expect(t.reloads).toHaveLength(1);
    t.reloads[0]!.resolve();
    t.events().navigated("file:///tmp/docs/README.md");
    expect(t.writes.at(-1)).toContain(`${ESC}[7mREADME.md `);
    t.app.fileChanged();
    await t.settle();
    expect(t.reloads).toHaveLength(1);
    t.events().navigated("file:///tmp/docs/guide.html");
    expect(t.writes.at(-1)).toContain(`${ESC}[7mguide.html `);
  });

  test("a page that fails to open or resize ends the session", async () => {
    const t = setup();
    t.opened.reject(new Error("net::ERR_FILE_NOT_FOUND"));
    await t.settle();
    expect(t.failures).toEqual([new Error("net::ERR_FILE_NOT_FOUND")]);
  });
});
