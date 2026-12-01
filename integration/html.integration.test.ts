import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page as BrowserPage } from "puppeteer-core";
import { Chrome, resolveExecutable } from "../src/chrome.ts";
import { HERDR_FILE_TRANSFER_BYTES } from "../src/geometry.ts";
import { HtmlApp, htmlControls } from "../src/html/app.ts";
import { resolveFrameGeometry, type FrameGeometry } from "../src/html/geometry.ts";
import { HtmlPage, launchOptions, type DialogType, type PageEvents } from "../src/html/page.ts";
import { Term } from "../src/term.ts";

const exe = await resolveExecutable();

const SCALE = 2;
const CELL = { cellWpx: 14, cellHpx: 31 };
const SCREEN = { cols: 104, rows: 33 };
const PANE = resolveFrameGeometry(SCREEN, CELL, SCALE, null);
const ESC = "\x1b";
const PNG_IHDR_WIDTH_OFFSET = 16;
const PNG_IHDR_HEIGHT_OFFSET = 20;

const fixture = (name: string) => pathToFileURL(resolve(import.meta.dir, "fixtures", name)).href;

function fits(png: string, g: FrameGeometry): boolean {
  const data = Buffer.from(png, "base64");
  return data.readUInt32BE(PNG_IHDR_WIDTH_OFFSET) === g.widthPx && data.readUInt32BE(PNG_IHDR_HEIGHT_OFFSET) === g.heightPx;
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const end = performance.now() + timeoutMs;
  while (!(await check())) {
    if (performance.now() > end) throw new Error(`timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function recorder(): PageEvents & {
  frames: string[];
  stopped: string[];
  visited: string[];
  dialogs: [DialogType, string][];
  reset(): void;
} {
  const seen = {
    frames: [] as string[],
    stopped: [] as string[],
    visited: [] as string[],
    dialogs: [] as [DialogType, string][],
    frame: async (png: string) => void seen.frames.push(png),
    blocked: (url: string) => void seen.stopped.push(url),
    navigated: (url: string) => void seen.visited.push(url),
    dialog: (type: DialogType, message: string) => void seen.dialogs.push([type, message]),
    reset() {
      seen.frames.length = seen.stopped.length = seen.visited.length = seen.dialogs.length = 0;
    },
  };
  return seen;
}

function scrollbarRows(browserPage: BrowserPage, png: string): Promise<number> {
  return browserPage.evaluate(async (data: string) => {
    const img = new Image();
    img.src = "data:image/png;base64," + data;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const edge = ctx.getImageData(img.width - 8, 0, 1, img.height).data;
    const middle = ctx.getImageData(img.width >> 1, 0, 1, img.height).data;
    let rows = 0;
    for (let i = 0; i < edge.length; i += 4) {
      const d = Math.abs(edge[i]! - middle[i]!) + Math.abs(edge[i + 1]! - middle[i + 1]!) + Math.abs(edge[i + 2]! - middle[i + 2]!);
      if (d > 60) rows++;
    }
    return rows;
  }, png);
}

// One Chrome for the whole file: under Bun, launching Chrome over a pipe now and then hangs.
describe.skipIf(!exe)("html page", () => {
  const seen = recorder();
  let chrome: Chrome;
  let browserPage: BrowserPage;
  let page: HtmlPage;

  beforeAll(async () => {
    chrome = new Chrome(exe!);
    browserPage = await chrome.launch(launchOptions(SCALE));
    page = await HtmlPage.open(browserPage, fixture("page.html"), PANE, seen);
  }, 30000);

  afterAll(async () => {
    await chrome?.close();
  });

  async function show(name: string, g: FrameGeometry): Promise<void> {
    await browserPage.goto(fixture(name));
    seen.reset();
    await page.resize(g);
    await until(() => seen.frames.some((f) => fits(f, g)));
  }

  test("an HTML page is laid out at the image's CSS size and streams frames of the image's size, also after a resize", async () => {
    await until(() => seen.frames.some((f) => fits(f, PANE)));
    expect(await browserPage.evaluate(() => [devicePixelRatio, innerWidth, innerHeight])).toEqual([
      SCALE,
      PANE.widthCss,
      PANE.heightCss,
    ]);
    const settled = seen.frames.length;
    await browserPage.evaluate(() => scrollBy(0, 400));
    await until(() => seen.frames.length > settled);
    expect(seen.frames.slice(settled).every((f) => fits(f, PANE))).toBe(true);

    // Right after a resize Chrome sometimes sends one frame of neither size first; the screen drops it.
    const smaller = resolveFrameGeometry({ cols: 80, rows: 25 }, CELL, SCALE, null);
    await page.resize(smaller);
    await until(() => fits(seen.frames.at(-1)!, smaller));
  }, 30000);

  test("an SVG fills the image of a wide Herdr pane narrowed to the file transfer limit", async () => {
    const wide = resolveFrameGeometry({ cols: 400, rows: 80 }, CELL, SCALE, HERDR_FILE_TRANSFER_BYTES);
    await show("figure.svg", wide);
    expect(await browserPage.evaluate(() => document.documentElement.localName)).toBe("svg");
  }, 30000);

  test("links, location changes and new windows that leave file: are stopped and named, and the page stays", async () => {
    await show("links.html", PANE);
    const attempts = [
      ["#link", "https://example.com/link"],
      ["#assign", "https://example.com/assign"],
      ["#open", "https://example.com/open"],
      ["#tab", "https://example.com/tab"],
    ] as const;
    for (const [selector, url] of attempts) {
      await browserPage.click(selector);
      await until(() => seen.stopped.includes(url));
    }
    await until(async () => (await browserPage.browser().pages()).length === 1);
    expect(seen.stopped).toEqual(attempts.map(([, url]) => url));
    expect(await browserPage.evaluate(() => location.href)).toBe(fixture("links.html"));
    const frames = seen.frames.length;
    await browserPage.evaluate(() => (document.body.style.background = "#ffd33d"));
    await until(() => seen.frames.length > frames);
  }, 30000);

  test("a file: link opens in the page, also when it asks for a new window", async () => {
    await show("links.html", PANE);
    await browserPage.click("#local-tab");
    await until(() => browserPage.url() === fixture("page.html"));
    await until(async () => (await browserPage.browser().pages()).length === 1);
    await browserPage.goto(fixture("links.html"));
    await browserPage.click("#local");
    await until(() => browserPage.url() === fixture("page.html"));
    expect(seen.stopped).toEqual([]);
    expect(seen.visited).toEqual([fixture("page.html"), fixture("links.html"), fixture("page.html")]);
  }, 30000);

  test("dialogs are named and closed at once, confirm and prompt as cancelled, and frames go on after each", async () => {
    seen.reset();
    await browserPage.goto(fixture("dialogs.html"));
    await page.resize(PANE);
    await until(() => seen.frames.some((f) => fits(f, PANE)));
    const asked: { selector: string; dialog: [DialogType, string]; answer: unknown; background: string }[] = [
      { selector: "#alert", dialog: ["alert", "Hello"], answer: undefined, background: "#ffd33d" },
      { selector: "#confirm", dialog: ["confirm", "Delete?"], answer: false, background: "#2f81f7" },
      { selector: "#prompt", dialog: ["prompt", "Name?"], answer: null, background: "#cf222e" },
    ];
    for (const { selector, answer, background } of asked) {
      await browserPage.click(selector);
      expect(await browserPage.evaluate(() => (window as unknown as { answer: unknown }).answer)).toBe(answer);
      const frames = seen.frames.length;
      await browserPage.evaluate((color) => (document.body.style.background = color), background);
      await until(() => seen.frames.length > frames);
    }
    expect(seen.dialogs).toEqual([["alert", "Loaded"], ...asked.map((a) => a.dialog)]);

    await browserPage.click("#leave");
    await until(() => browserPage.url() === fixture("page.html"));
    expect(seen.dialogs.at(-1)).toEqual(["beforeunload", ""]);
  }, 30000);

  test("a long page shows its scrollbar while it scrolls", async () => {
    await show("page.html", PANE);
    await browserPage.mouse.move(PANE.widthCss / 2, PANE.heightCss / 2);
    await browserPage.mouse.wheel({ deltaY: 600 });
    await until(async () => (await scrollbarRows(browserPage, seen.frames.at(-1)!)) > 0);
  }, 30000);

  async function terminal(): Promise<(bytes: string) => void> {
    const app = new HtmlApp({
      term: { size: () => SCREEN, write: () => {}, writeAndWait: async () => {} },
      cell: CELL,
      filename: "controls.html",
      frameBytes: null,
      open: async () => page,
      isShuttingDown: () => false,
      fail: async (e) => {
        throw e;
      },
    });
    const term = new Term(htmlControls);
    term.onKey((k) => app.key(k));
    await new Promise((r) => setTimeout(r, 0));
    return (bytes) => (term as unknown as { feed(b: Buffer): void }).feed(Buffer.from(bytes));
  }

  const sgr = (code: number, [x, y]: readonly [number, number], final = "M") =>
    `${ESC}[<${code};${Math.round(x * SCALE)};${Math.round(y * SCALE)}${final}`;
  const PRESS = 0;
  const DRAG = 32;
  const MOVE = 35;
  const WHEEL_DOWN = 65;

  async function box(selector: string): Promise<{ left: number; right: number; middle: number; center: [number, number] }> {
    const { left, right, top, bottom } = await browserPage.$eval(selector, (el) => el.getBoundingClientRect().toJSON());
    const middle = (top + bottom) / 2;
    return { left, right, middle, center: [(left + right) / 2, middle] };
  }

  const value = (selector: string, key: string) =>
    browserPage.$eval(selector, (el, k) => (el as unknown as Record<string, unknown>)[k], key);
  const data = (selector: string, key: string) => browserPage.$eval(selector, (el, k) => (el as HTMLElement).dataset[k], key);

  test("a click on a button reaches it", async () => {
    await show("controls.html", PANE);
    const send = await terminal();
    const { center } = await box("#button");
    send(sgr(MOVE, center) + sgr(PRESS, center) + sgr(PRESS, center, "m"));
    await until(async () => (await data("#button", "clicks")) === "1");
  }, 30000);

  test("a slider follows a drag, and a drag released outside the pane ends where it left", async () => {
    await show("controls.html", PANE);
    const send = await terminal();
    const { left, right, middle } = await box("#slider");
    const along = (f: number): [number, number] => [left + f * (right - left), middle];

    send(sgr(PRESS, along(0.02)));
    for (let f = 0.1; f <= 0.5; f += 0.1) send(sgr(DRAG, along(f)));
    send(sgr(PRESS, along(0.5), "m"));
    await until(async () => (await data("body", "mouseups")) === "1");
    expect(Number(await value("#slider", "value"))).toBeWithin(45, 56);

    send(sgr(PRESS, along(0.5)));
    for (let f = 0.6; f <= 1.2; f += 0.1) send(sgr(DRAG, along(f)));
    send(sgr(MOVE, [left, middle + 200]));
    await until(async () => (await data("body", "mouseups")) === "2");
    expect(await value("#slider", "value")).toBe("100");
    for (let f = 1; f >= 0; f -= 0.25) send(sgr(MOVE, along(f)));
    await new Promise((r) => setTimeout(r, 100));
    expect(await value("#slider", "value")).toBe("100");
    expect(await data("body", "mouseups")).toBe("2");
  }, 30000);

  test("the wheel scrolls the page one cell per report", async () => {
    await show("controls.html", PANE);
    const send = await terminal();
    send(sgr(WHEEL_DOWN, [300, 300]).repeat(6));
    await until(async () => (await browserPage.evaluate(() => scrollY)) === 6 * (CELL.cellHpx / SCALE));
  }, 30000);

  test("text typed into a field lands there, edited by Backspace and the arrows", async () => {
    await show("controls.html", PANE);
    const send = await terminal();
    const { center } = await box("#field");
    send(sgr(PRESS, center) + sgr(PRESS, center, "m"));
    send("héllo\x7f!" + `${ESC}[D` + "x" + `${ESC}[C` + " あ😀");
    await until(async () => (await value("#field", "value")) === "héllx! あ😀");
  }, 30000);

  test("closing Chrome deletes its temporary profile once Chrome has exited", async () => {
    const process = browserPage.browser().process()!;
    const profile = process.spawnargs.find((a) => a.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    expect(existsSync(profile)).toBe(true);
    await chrome.close();
    expect(process.exitCode !== null || process.signalCode !== null).toBe(true);
    expect(existsSync(profile)).toBe(false);
  }, 30000);
});
