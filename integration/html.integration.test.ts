import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { CDPSession, Page as BrowserPage } from "puppeteer-core";
import { Chrome, resolveExecutable } from "../src/chrome.ts";
import { HERDR_FILE_TRANSFER_BYTES } from "../src/geometry.ts";
import { HtmlApp, htmlControls } from "../src/html/app.ts";
import { resolveFrameGeometry, type FrameGeometry } from "../src/html/geometry.ts";
import { keyEvents } from "../src/html/input.ts";
import { HtmlPage, launchOptions, type DialogType, type PageEvents } from "../src/html/page.ts";
import { Term } from "../src/term.ts";
import { FakeTerminal } from "../src/test-terminal.ts";
import { watchFile } from "../src/watch.ts";

const exe = await resolveExecutable();

const SCALE = 2;
const CELL = { cellWpx: 14, cellHpx: 31 };
const SCREEN = { cols: 104, rows: 33 };
const PANE = resolveFrameGeometry(SCREEN, CELL, SCALE, null);
const ESC = "\x1b";
const PNG_IHDR_WIDTH_OFFSET = 16;
const PNG_IHDR_HEIGHT_OFFSET = 20;

const fixture = (name: string) => pathToFileURL(resolve(import.meta.dirname, "fixtures", name)).href;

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

type Rgb = readonly [number, number, number];

const BAND_CSS_PX = 100;
const bandColor = (red: number, band: number): Rgb => [red, band * 5, 0];

function bandRows(red: number, count = 40): string {
  const band = (i: number) => `<div style="height: ${BAND_CSS_PX}px; background: rgb(${bandColor(red, i).join()})"></div>`;
  return Array.from({ length: count }, (_, i) => band(i)).join("");
}

const bands = (red: number, count = 40, head = "") => `<!doctype html>${head}<body style="margin: 0">${bandRows(red, count)}</body>`;

const bandsAddedBy = (schedule: string, head = "") => (red: number) =>
  `<!doctype html>${head}<body style="margin: 0"><script>(${schedule})(() => document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(bandRows(red))}))</script></body>`;

const svg = (fill: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="rgb(${fill})"/></svg>`;

function colorAt(browserPage: BrowserPage, png: string, x: number, y: number): Promise<Rgb | null> {
  return browserPage
    .evaluate(
      async (data: string, x: number, y: number) => {
        const img = new Image();
        img.src = "data:image/png;base64," + data;
        await img.decode();
        const ctx = new OffscreenCanvas(img.width, img.height).getContext("2d")!;
        ctx.drawImage(img, 0, 0);
        const [r, g, b] = ctx.getImageData(x, y, 1, 1).data;
        return [r!, g!, b!] as const;
      },
      png,
      x,
      y,
    )
    .catch(() => null);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const near = (a: Rgb | null, b: Rgb) => a !== null && a.every((v, i) => Math.abs(v - b[i]!) <= 2);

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

describe("html page", { skip: !exe && "no Chrome" }, () => {
  const seen = recorder();
  let chrome: Chrome;
  let browserPage: BrowserPage;
  let page: HtmlPage;

  before(async () => {
    chrome = new Chrome(exe!);
    browserPage = await chrome.launch(launchOptions(SCALE));
    page = await HtmlPage.open(browserPage, fixture("page.html"), PANE, "light", seen);
  });

  after(async () => {
    await chrome?.close();
  });

  async function show(url: string, g: FrameGeometry): Promise<void> {
    await browserPage.goto(url);
    seen.reset();
    await page.setTheme("light");
    await page.resize(g);
    await until(() => seen.frames.some((f) => fits(f, g)));
  }

  test("an HTML page is laid out at the image's CSS size and streams frames of the image's size, also after a resize", async () => {
    await until(() => seen.frames.some((f) => fits(f, PANE)));
    assert.deepEqual(await browserPage.evaluate(() => [devicePixelRatio, innerWidth, innerHeight]), [
      SCALE,
      PANE.widthCss,
      PANE.heightCss,
    ]);
    const settled = seen.frames.length;
    await browserPage.evaluate(() => scrollBy(0, 400));
    await until(() => seen.frames.length > settled);
    assert.equal(seen.frames.slice(settled).every((f) => fits(f, PANE)), true);

    // Right after a resize Chrome sometimes sends one frame of neither size first; the screen drops it.
    const smaller = resolveFrameGeometry({ cols: 80, rows: 25 }, CELL, SCALE, null);
    await page.resize(smaller);
    await until(() => fits(seen.frames.at(-1)!, smaller));
  });

  test("a wheel turned past the end leaves nothing that moves the page after a script scrolls it and a click", async () => {
    await show(fixture("page.html"), PANE);
    for (let i = 0; i < 8; i++) {
      await page.mouse({ type: "mouseWheel", x: 100, y: 100, deltaX: 0, deltaY: 4000 });
      await sleep(20);
    }
    await browserPage.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    await sleep(100);
    await page.mouse({ type: "mouseMoved", x: 200, y: 50, button: "none", buttons: 0 });
    await page.mouse({ type: "mousePressed", x: 200, y: 50, button: "left", buttons: 1, clickCount: 1 });
    await page.mouse({ type: "mouseReleased", x: 200, y: 50, button: "left", buttons: 0, clickCount: 1 });
    await sleep(600);
    assert.equal(await browserPage.evaluate(() => scrollY), 0);
  });

  test("an SVG fills the image of a wide Herdr pane narrowed to the file transfer limit", async () => {
    const wide = resolveFrameGeometry({ cols: 400, rows: 80 }, CELL, SCALE, HERDR_FILE_TRANSFER_BYTES);
    await show(fixture("figure.svg"), wide);
    assert.equal(await browserPage.evaluate(() => document.documentElement.localName), "svg");
  });

  test("links, location changes and new windows that leave file: are stopped and named, and the page stays, in frames of the pane's size", async () => {
    await show(fixture("links.html"), PANE);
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
    assert.deepEqual(seen.stopped, attempts.map(([, url]) => url));
    assert.equal(await browserPage.evaluate(() => location.href), fixture("links.html"));
    const frames = seen.frames.length;
    await browserPage.evaluate(() => (document.body.style.background = "#ffd33d"));
    await until(() => seen.frames.slice(frames).some((f) => fits(f, PANE)));
  });

  const blank = { x: PANE.widthCss / 2, y: PANE.heightCss - 10, button: "left", clickCount: 1 } as const;

  const restarters: [string, () => Promise<unknown>][] = [
    [
      "a click it passes on",
      async () => {
        await page.mouse({ type: "mousePressed", ...blank, buttons: 1 });
        await page.mouse({ type: "mouseReleased", ...blank, buttons: 0 });
      },
    ],
    [
      "a key it passes on",
      async () => {
        for (const event of keyEvents({ type: "char", char: "x" })) await page.key(event);
      },
    ],
    ["a switch of the theme", () => page.setTheme("dark")],
    ["a new window it closes", () => browserPage.click("#tab")],
  ];
  for (const [cause, act] of restarters) {
    test(`once Chrome stops sending frames, they come again after ${cause}, showing the page as it is`, async () => {
      await show(fixture("links.html"), PANE);
      await (page as unknown as { session: CDPSession }).session.send("Page.stopScreencast");
      await sleep(300);
      const frames = seen.frames.length;
      const blue: Rgb = [47, 129, 247];
      await browserPage.evaluate((c) => (document.body.style.background = `rgb(${c.join()})`), blue);
      await sleep(1500);
      assert.equal(seen.frames.length, frames);
      await act();
      await until(async () => near(await colorAt(browserPage, seen.frames.at(-1)!, blank.x * SCALE, blank.y * SCALE), blue));
    });
  }

  test("a file: link opens in the page, also when it asks for a new window, in frames of the pane's size", async () => {
    await show(fixture("links.html"), PANE);
    await browserPage.click("#local-tab");
    await until(() => browserPage.url() === fixture("page.html"));
    await until(async () => (await browserPage.browser().pages()).length === 1);
    const frames = seen.frames.length;
    await browserPage.evaluate(() => (document.body.style.background = "#ffd33d"));
    await until(() => seen.frames.slice(frames).some((f) => fits(f, PANE)));
    await browserPage.goto(fixture("links.html"));
    await browserPage.click("#local");
    await until(() => browserPage.url() === fixture("page.html"));
    assert.deepEqual(seen.stopped, []);
    assert.deepEqual(seen.visited, [fixture("page.html"), fixture("links.html"), fixture("page.html")]);
  });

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
      assert.equal(await browserPage.evaluate(() => (window as unknown as { answer: unknown }).answer), answer);
      const frames = seen.frames.length;
      await browserPage.evaluate((color) => (document.body.style.background = color), background);
      await until(() => seen.frames.length > frames);
    }
    assert.deepEqual(seen.dialogs, [["alert", "Loaded"], ...asked.map((a) => a.dialog)]);

    await browserPage.click("#leave");
    await until(() => browserPage.url() === fixture("page.html"));
    assert.deepEqual(seen.dialogs.at(-1), ["beforeunload", ""]);
  });

  test("a long page shows its scrollbar while it scrolls", async () => {
    await show(fixture("page.html"), PANE);
    await browserPage.mouse.move(PANE.widthCss / 2, PANE.heightCss / 2);
    await browserPage.mouse.wheel({ deltaY: 600 });
    await until(async () => (await scrollbarRows(browserPage, seen.frames.at(-1)!)) > 0);
  });

  async function terminal(): Promise<(bytes: string) => void> {
    const path = resolve(import.meta.dirname, "fixtures", "controls.html");
    const app = new HtmlApp({
      term: { size: () => SCREEN, write: () => {}, writeAndWait: async () => {} },
      cell: CELL,
      path,
      pagePath: path,
      frameBytes: null,
      open: async () => page,
      isShuttingDown: () => false,
      fail: async (e) => {
        throw e;
      },
    });
    const fake = new FakeTerminal(SCREEN);
    const term = new Term(htmlControls, fake.stdin, fake.stdout);
    term.enableInput();
    term.onKey((k) => app.key(k));
    await new Promise((r) => setTimeout(r, 0));
    return (bytes) => fake.type(bytes);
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
    await show(fixture("controls.html"), PANE);
    const send = await terminal();
    const { center } = await box("#button");
    send(sgr(MOVE, center) + sgr(PRESS, center) + sgr(PRESS, center, "m"));
    await until(async () => (await data("#button", "clicks")) === "1");
  });

  test("a slider follows a drag, and a drag released outside the pane ends where it left", async () => {
    await show(fixture("controls.html"), PANE);
    const send = await terminal();
    const { left, right, middle } = await box("#slider");
    const along = (f: number): [number, number] => [left + f * (right - left), middle];

    send(sgr(PRESS, along(0.02)));
    for (let f = 0.1; f <= 0.5; f += 0.1) send(sgr(DRAG, along(f)));
    send(sgr(PRESS, along(0.5), "m"));
    await until(async () => (await data("body", "mouseups")) === "1");
    assert.ok(Number(await value("#slider", "value")) >= 45 && Number(await value("#slider", "value")) < 56);

    send(sgr(PRESS, along(0.5)));
    for (let f = 0.6; f <= 1.2; f += 0.1) send(sgr(DRAG, along(f)));
    send(sgr(MOVE, [left, middle + 200]));
    await until(async () => (await data("body", "mouseups")) === "2");
    assert.equal(await value("#slider", "value"), "100");
    for (let f = 1; f >= 0; f -= 0.25) send(sgr(MOVE, along(f)));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await value("#slider", "value"), "100");
    assert.equal(await data("body", "mouseups"), "2");
  });

  test("the wheel scrolls the page one cell per report", async () => {
    await show(fixture("controls.html"), PANE);
    const send = await terminal();
    send(sgr(WHEEL_DOWN, [300, 300]).repeat(6));
    await until(async () => (await browserPage.evaluate(() => scrollY)) === 6 * (CELL.cellHpx / SCALE));
  });

  test("text typed into a field lands there, edited by Backspace and the arrows", async () => {
    await show(fixture("controls.html"), PANE);
    const send = await terminal();
    const { center } = await box("#field");
    send(sgr(PRESS, center) + sgr(PRESS, center, "m"));
    send("héllo\x7f!" + `${ESC}[D` + "x" + `${ESC}[C` + " あ😀");
    await until(async () => (await value("#field", "value")) === "héllx! あ😀");
  });

  const [UP, DOWN, RIGHT, LEFT] = [`${ESC}[A`, `${ESC}[B`, `${ESC}[C`, `${ESC}[D`] as const;

  // Not clicked into: on Linux a click opens Chrome's own list, which takes the arrows.
  test("the arrows step a select, past options that are disabled or hidden, telling the page once per step and showing it", async () => {
    await show(fixture("select.html"), PANE);
    const send = await terminal();
    await browserPage.focus("#fruit");
    send(DOWN + DOWN + DOWN + UP + LEFT + RIGHT);
    await until(async () => (await data("#fruit", "keys")) === "ArrowDown ArrowDown ArrowDown ArrowUp ArrowLeft ArrowRight ");
    assert.equal(await data("#fruit", "inputs"), "4 5 4 0 4 ");
    assert.equal(await data("#fruit", "changes"), "4 5 4 0 4 ");
    assert.equal(await value("#fruit", "selectedIndex"), 4);
    await until(async () => near(await background(seen.frames.at(-1)!), [47, 129, 247]));
  });

  test("a select keeps its value when the page takes the arrow", async () => {
    await show(fixture("select.html"), PANE);
    const send = await terminal();
    await browserPage.focus("#kept");
    send(DOWN);
    await until(async () => (await data("#kept", "keys")) === "ArrowDown ");
    assert.equal(await value("#kept", "selectedIndex"), 0);
    assert.equal(await data("#kept", "changes"), undefined);
  });

  const DARK: Rgb = [13, 17, 23];
  const LIGHT: Rgb = [255, 255, 255];
  const dark = () => browserPage.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches);
  const background = (png: string) => colorAt(browserPage, png, PANE.widthPx >> 1, PANE.heightPx - 20);

  test("t switches prefers-color-scheme and the frame with it while nothing takes text, and never reaches the page", async () => {
    await show(fixture("controls.html"), PANE);
    const send = await terminal();
    const keys = async (last: string) => {
      await until(async () => (await data("body", "keys"))?.endsWith(last) ?? false);
      return data("body", "keys");
    };

    send("t");
    await until(async () => near(await background(seen.frames.at(-1)!), DARK));
    assert.equal(await dark(), true);
    send("x");
    assert.equal(await keys("x"), "x");

    send("t");
    await until(async () => near(await background(seen.frames.at(-1)!), LIGHT));
    assert.equal(await dark(), false);
    send("y");
    assert.equal(await keys("y"), "xy");
  });

  test("t is typed into a field that has focus, also right after the click that gave it, and the theme stays", async () => {
    await show(fixture("controls.html"), PANE);
    const send = await terminal();
    const { center } = await box("#field");
    send(sgr(PRESS, center) + sgr(PRESS, center, "m") + "t");
    await until(async () => (await value("#field", "value")) === "t");
    assert.equal(await data("body", "keys"), "t");
    assert.equal(await dark(), false);
  });

  test("a field in a frame takes t while the frame has focus, and t switches the theme once the focus leaves", async () => {
    await show(fixture("framed.html"), PANE);
    const send = await terminal();
    const frame = browserPage.frames().find((f) => f.url() === fixture("controls.html"))!;
    const offset = await browserPage.$eval("iframe", (el) => [el.getBoundingClientRect().left, el.getBoundingClientRect().top]);
    const field = await frame.$eval("#field", (el) => el.getBoundingClientRect().toJSON());
    const center: [number, number] = [offset[0]! + (field.left + field.right) / 2, offset[1]! + (field.top + field.bottom) / 2];
    const outside: [number, number] = [PANE.widthCss / 2, PANE.heightCss - 10];

    send(sgr(PRESS, center) + sgr(PRESS, center, "m") + "t");
    await until(async () => (await frame.$eval("#field", (el) => (el as HTMLInputElement).value)) === "t");
    assert.equal(await dark(), false);

    send(sgr(PRESS, outside) + sgr(PRESS, outside, "m") + "t");
    await until(dark);
    send("t");
    await until(async () => !(await dark()));
    assert.equal(await frame.$eval("#field", (el) => (el as HTMLInputElement).value), "t");
  });

  describe("on save", () => {
    let dir: string;

    before(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), "mdpx-reload-")));
    });

    after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    // A save written right after the watcher started went unseen in 6 of about 180 runs of this file,
    // so the watcher starts before the page loads the file, as in mdpx. The write that creates the
    // file can then bring one reload more than a test makes, and the tests allow for it.
    async function openWatched(name: string, content: string): Promise<{ path: string; close(): Promise<void> }> {
      const path = join(dir, name);
      const reloads: Promise<void>[] = [];
      let loaded = false;
      const watcher = watchFile(path, () => {
        if (loaded) reloads.push(page.reload());
      });
      writeFileSync(path, content);
      await show(pathToFileURL(path).href, PANE);
      loaded = true;
      return {
        path,
        async close() {
          watcher.close();
          await Promise.all(reloads);
        },
      };
    }

    const topLeft = (png: string) => colorAt(browserPage, png, 10, 10);
    const filled = (c: Rgb) =>
      `<!doctype html><link rel="stylesheet" href="style.css"><body style="margin: 0; background: rgb(${c.join()})"></body>`;
    const OLD: Rgb = [47, 129, 247];
    const NEW: Rgb = [255, 211, 61];

    test("rewriting the file brings a frame of its new content, for an HTML page and an SVG", async () => {
      for (const [name, write] of [
        ["out.html", filled],
        ["out.svg", (c: Rgb) => svg(c.join())],
      ] as const) {
        const file = await openWatched(name, write(OLD));
        try {
          await until(async () => near(await topLeft(seen.frames.at(-1)!), OLD));
          writeFileSync(file.path, write(NEW));
          await until(async () => near(await topLeft(seen.frames.at(-1)!), NEW));
        } finally {
          await file.close();
        }
      }
    });

    test("a stylesheet the page loads is not watched, only the file itself", async () => {
      const file = await openWatched("solo.html", filled(OLD));
      const quiet = () => sleep(300);
      try {
        writeFileSync(join(dir, "style.css"), "p { color: red }");
        writeFileSync(file.path, filled(NEW));
        await until(async () => near(await topLeft(seen.frames.at(-1)!), NEW));
        await quiet();
        const visits = seen.visited.length;
        writeFileSync(join(dir, "style.css"), "p { color: blue }");
        await quiet();
        assert.equal(seen.visited.length, visits);
      } finally {
        await file.close();
      }
    });

    test("a page switched to dark stays dark when a save reloads it", async () => {
      const themed = (c: Rgb) =>
        `<!doctype html><style>body { margin: 0 } @media (prefers-color-scheme: dark) { body { background: rgb(${DARK.join()}) } }</style><div style="height: 100px; background: rgb(${c.join()})"></div>`;
      const file = await openWatched("themed.html", themed(OLD));
      try {
        const send = await terminal();
        send("t");
        await until(async () => near(await background(seen.frames.at(-1)!), DARK));
        writeFileSync(file.path, themed(NEW));
        await until(async () => near(await topLeft(seen.frames.at(-1)!), NEW));
        await until(async () => near(await background(seen.frames.at(-1)!), DARK));
        await until(() => dark().catch(() => false));
      } finally {
        await file.close();
      }
    });

    const scrolled = () => browserPage.evaluate(() => scrollY).catch(() => null);
    const showsBand = (red: number, band: number) => until(async () => near(await topLeft(seen.frames.at(-1)!), bandColor(red, band)));

    async function scrollToBand(red: number, band: number): Promise<void> {
      await until(async () => {
        await browserPage.evaluate((top: number) => scrollTo({ top, behavior: "instant" }), band * BAND_CSS_PX).catch(() => {});
        return near(await topLeft(seen.frames.at(-1)!), bandColor(red, band));
      });
    }

    test("a page reloaded on save comes back where it was scrolled, also after saves in quick succession", async () => {
      const file = await openWatched("scrolled.html", bands(0));
      try {
        await scrollToBand(0, 10);
        for (const red of [80, 160, 240]) {
          writeFileSync(file.path, bands(red));
          await sleep(40);
        }
        await showsBand(240, 10);
        await until(async () => (await scrolled()) === 10 * BAND_CSS_PX);
      } finally {
        await file.close();
      }
    });

    const latecomers: [string, (red: number) => string][] = [
      ["adds its content two animation frames in", bandsAddedBy("(f) => requestAnimationFrame(() => requestAnimationFrame(f))")],
      ["adds its content 300ms after it loads", bandsAddedBy('(f) => addEventListener("load", () => setTimeout(f, 300))')],
      ["restores its scroll position itself", (red: number) => bands(red, 40, '<script>history.scrollRestoration = "manual"</script>')],
    ];
    for (const [habit, write] of latecomers) {
      test(`a page that ${habit} comes back where it was scrolled`, async () => {
        const file = await openWatched("late.html", write(0));
        try {
          await scrollToBand(0, 10);
          writeFileSync(file.path, write(240));
          await showsBand(240, 10);
          await until(async () => (await scrolled()) === 10 * BAND_CSS_PX);
        } finally {
          await file.close();
        }
      });
    }

    test("a page that scrolls smoothly is put back where it was at once, not scrolled there", async () => {
      const write = bandsAddedBy("(f) => requestAnimationFrame(() => requestAnimationFrame(f))", "<style>html { scroll-behavior: smooth }</style>");
      const file = await openWatched("smooth.html", write(0));
      try {
        await scrollToBand(0, 10);
        const from = seen.frames.length;
        writeFileSync(file.path, write(240));
        await showsBand(240, 10);
        const shown: number[] = [];
        for (const png of seen.frames.slice(from)) {
          const color = await topLeft(png);
          if (color && Math.abs(color[0] - 240) <= 2) shown.push(Math.round(color[1] / 5));
        }
        assert.deepEqual(shown.filter((band) => band !== 0 && band !== 10), []);
      } finally {
        await file.close();
      }
    });

    test("a save that removes the file before writing it again comes back where it was scrolled", async () => {
      const file = await openWatched("replaced.html", bands(0));
      try {
        await scrollToBand(0, 10);
        unlinkSync(file.path);
        await until(() => browserPage.url().startsWith("chrome-error:"));
        writeFileSync(file.path, bands(80));
        await showsBand(80, 10);
        await until(async () => (await scrolled()) === 10 * BAND_CSS_PX);
      } finally {
        await file.close();
      }
    });

    test("once the reader scrolls, a save keeps the page where the reader left it", async () => {
      const file = await openWatched("moved.html", bands(0));
      try {
        await scrollToBand(0, 10);
        writeFileSync(file.path, bands(80));
        await showsBand(80, 10);
        page.mouse({ type: "mouseWheel", x: 100, y: 100, deltaX: 0, deltaY: 5 * BAND_CSS_PX });
        await until(async () => (await scrolled()) === 15 * BAND_CSS_PX);
        writeFileSync(file.path, bands(160));
        await showsBand(160, 15);
        await until(async () => (await scrolled()) === 15 * BAND_CSS_PX);
      } finally {
        await file.close();
      }
    });

    test("a page that got shorter is shown at its end, and left to itself once its height settles", async () => {
      const file = await openWatched("shorter.html", bands(0));
      try {
        await scrollToBand(0, 30);
        writeFileSync(file.path, bands(80, 20));
        await until(async () => (await scrolled()) === 20 * BAND_CSS_PX - PANE.heightCss);
        await until(async () => {
          await browserPage.evaluate(() => scrollTo({ top: 0, behavior: "instant" })).catch(() => {});
          await sleep(100);
          return (await scrolled()) === 0;
        }, 10000);
      } finally {
        await file.close();
      }
    });

    test("a reader's scroll while the page waits for its content keeps it from coming back", async () => {
      const write = bandsAddedBy('(f) => addEventListener("load", () => setTimeout(f, 1000))');
      const file = await openWatched("waiting.html", write(0));
      try {
        await scrollToBand(0, 10);
        writeFileSync(file.path, write(80));
        await until(async () => near(await topLeft(seen.frames.at(-1)!), [255, 255, 255]));
        page.mouse({ type: "mouseWheel", x: 100, y: 100, deltaX: 0, deltaY: -BAND_CSS_PX });
        await showsBand(80, 0);
        await sleep(300);
        assert.equal(await scrolled(), 0);
      } finally {
        await file.close();
      }
    });

    // Chrome refused about half the reloads sent 2-5ms after another (macOS, Chrome 158).
    test("a reload refused while the page changes over to the next document is sent again", async () => {
      await show(fixture("page.html"), PANE);
      for (let i = 0; i < 24; i++) {
        await page.reload();
        await sleep(1 + (i % 6));
        await page.reload();
      }
      assert.equal(browserPage.url(), fixture("page.html"));
    });
  });

  test("closing Chrome deletes its temporary profile once Chrome has exited", async () => {
    const process = browserPage.browser().process()!;
    const profile = process.spawnargs.find((a) => a.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    assert.equal(existsSync(profile), true);
    await chrome.close();
    assert.equal(process.exitCode !== null || process.signalCode !== null, true);
    assert.equal(existsSync(profile), false);
  });
});
