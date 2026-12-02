import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Page as BrowserPage } from "puppeteer-core";
import type { Chrome } from "../chrome.ts";
import { detectFileTransferBytes, type CellSize } from "../geometry.ts";
import type { ScrollDelta } from "../scheduler.ts";
import type { Controls, Input, Key, Term } from "../term.ts";
import type { Theme } from "../theme.ts";
import { resolveFrameGeometry, sameImage, type FrameGeometry } from "./geometry.ts";
import { InputQueue, keyEvents, Mouse, parseMouse, type KeyEvent, type MouseEvent } from "./input.ts";
import { HtmlPage, launchOptions, type DialogType, type PageEvents } from "./page.ts";
import { FrameGate, frameEscape, resizeEscape, statusEscape } from "./screen.ts";

const SCALE = 2;
const KEY_CTRL_C = "\x03";
const THEME_KEY = { type: "char", char: "t" } as const satisfies Input;
const MOUSE_ANY_MOTION = 1003;
const MOUSE_SGR = 1006;
const MOUSE_SGR_PIXELS = 1016;

/**
 * Ctrl-C quits and `t` switches the theme, though `t` is typed while the page takes text.
 * Everything else, mouse reports included, is input for the page.
 */
export function htmlKeys(input: Input): Key {
  if (input.type === "char" && input.char === KEY_CTRL_C) return { type: "quit" };
  if (input.type === "char" && input.char === THEME_KEY.char) return { type: "theme" };
  return { type: "input", input };
}

export const htmlControls: Controls = { modes: [MOUSE_ANY_MOTION, MOUSE_SGR, MOUSE_SGR_PIXELS], keymap: htmlKeys };

function filePath(url: string): string | null {
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
}

function dialogNotice(type: DialogType, message: string): string {
  const text = message.replace(/\s+/g, " ").trim();
  return text ? `${type}: ${text}` : type;
}

export interface ScreencastPage {
  resize(geometry: FrameGeometry): Promise<void>;
  setTheme(theme: Theme): Promise<void>;
  takesText(): Promise<boolean>;
  mouse(event: MouseEvent): Promise<void>;
  key(event: KeyEvent): Promise<void>;
  /** Only a page whose keymap has scroll keys needs to take them. */
  scroll?(delta: ScrollDelta): Promise<void>;
  reload(): Promise<void>;
}

export interface ScreencastEvents extends PageEvents {
  /** Whether the page keeps the end of the file in view as it grows. */
  following(on: boolean): void;
}

export interface HtmlAppDeps {
  term: Pick<Term, "size" | "write" | "writeAndWait">;
  cell: CellSize;
  /** The watched file, named on the status line. */
  path: string;
  /** The file the page loads to show `path`: `path` itself, or a page that renders it. */
  pagePath: string;
  frameBytes: number | null;
  open(geometry: FrameGeometry, theme: Theme, events: ScreencastEvents): Promise<ScreencastPage>;
  isShuttingDown(): boolean;
  fail(error: unknown): Promise<never>;
}

export class HtmlApp {
  private geometry: FrameGeometry;
  private readonly gate: FrameGate;
  private readonly page: Promise<ScreencastPage>;
  private ready: ScreencastPage | null = null;
  private readonly input = new InputQueue();
  private readonly mouse = new Mouse((event) => this.input.send(() => this.ready?.mouse(event)));
  private theme: Theme = "light";
  private pageWork: Promise<void> = Promise.resolve();
  private resizePending = false;
  private reloadPending = false;
  private document: string;
  private showsWatchedFile = true;
  private following = false;
  private notice = "";

  constructor(private readonly deps: HtmlAppDeps) {
    this.document = basename(deps.path);
    this.geometry = this.measure(deps.cell);
    this.gate = new FrameGate(this.geometry);
    this.write(this.status());
    this.page = deps.open(this.geometry, this.theme, {
      frame: (png) => this.show(png),
      blocked: (url) => this.notify(`blocked ${url}`),
      navigated: (url) => this.navigated(url),
      dialog: (type, message) => this.notify(dialogNotice(type, message)),
      following: (on) => {
        this.following = on;
        this.write(this.status());
      },
    });
    this.page.then(
      (page) => (this.ready = page),
      (e) => deps.fail(e),
    );
  }

  key(k: Key): void {
    const page = this.ready;
    if (!page) return;
    if (k.type === "theme") return this.input.barrier(() => this.themeKey(page));
    if (k.type === "scroll") return this.input.barrier(async () => page.scroll?.(k.delta).catch((e) => this.deps.fail(e)));
    if (k.type !== "input") return;
    const mouse = parseMouse(k.input);
    if (mouse) this.mouse.report(mouse, this.geometry);
    else for (const event of keyEvents(k.input)) this.input.send(() => page.key(event));
  }

  resize(cell: CellSize): void {
    const previous = this.geometry;
    this.geometry = this.measure(cell);
    const kept = sameImage(previous, this.geometry);
    if (!kept) this.gate.expect(this.geometry);
    this.write(resizeEscape(this.geometry, kept) + this.status());
    if (kept) return;
    this.resizePending = true;
    this.enqueue(async (page) => {
      if (!this.resizePending) return;
      this.resizePending = false;
      await page.resize(this.geometry);
    });
  }

  fileChanged(): void {
    this.reloadPending = true;
    this.enqueue(async (page) => {
      if (!this.reloadPending) return;
      this.reloadPending = false;
      if (this.showsWatchedFile) await page.reload();
    });
  }

  private enqueue(apply: (page: ScreencastPage) => Promise<void>): void {
    this.pageWork = this.pageWork.then(async () => {
      try {
        await apply(await this.page);
      } catch (e) {
        await this.deps.fail(e);
      }
    });
  }

  private async themeKey(page: ScreencastPage): Promise<void> {
    if (await page.takesText()) {
      for (const event of keyEvents(THEME_KEY)) await page.key(event);
      return;
    }
    this.theme = this.theme === "light" ? "dark" : "light";
    await page.setTheme(this.theme).catch((e) => this.deps.fail(e));
  }

  private async show(pngBase64: string): Promise<void> {
    if (this.deps.isShuttingDown() || !this.gate.accept(pngBase64)) return;
    await this.deps.term.writeAndWait(frameEscape(pngBase64));
  }

  private navigated(url: string): void {
    const path = filePath(url);
    this.showsWatchedFile = path === this.deps.pagePath;
    this.following = false;
    this.document = this.showsWatchedFile ? basename(this.deps.path) : path === null ? url : basename(path);
    this.write(this.status());
  }

  private notify(text: string): void {
    this.notice = text;
    this.write(this.status());
  }

  private status(): string {
    const parts = [this.document, this.following ? "follow" : "", this.notice];
    return statusEscape(this.geometry, parts.filter(Boolean).join("  "));
  }

  private write(data: string): void {
    if (!this.deps.isShuttingDown()) this.deps.term.write(data);
  }

  private measure(cell: CellSize): FrameGeometry {
    return resolveFrameGeometry(this.deps.term.size(), cell, SCALE, this.deps.frameBytes);
  }
}

export interface HtmlSession {
  term: Pick<Term, "size" | "write" | "writeAndWait">;
  cell: CellSize;
  chrome: Pick<Chrome, "launch" | "executablePath">;
  isShuttingDown(): boolean;
  shutdown(code: number, message?: string): Promise<never>;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function launchPage(session: HtmlSession): Promise<BrowserPage> {
  const { chrome } = session;
  const browserPage = await chrome
    .launch(launchOptions(SCALE))
    .catch((e) => session.shutdown(1, `cannot launch Chrome (${chrome.executablePath}): ${errorMessage(e)}`));
  browserPage.browser().once("disconnected", () => void session.shutdown(1, "Chrome exited"));
  return browserPage;
}

export function screencastApp(
  path: string,
  pagePath: string,
  session: HtmlSession,
  open: HtmlAppDeps["open"],
): HtmlApp {
  return new HtmlApp({
    term: session.term,
    cell: session.cell,
    path,
    pagePath,
    frameBytes: detectFileTransferBytes(),
    isShuttingDown: session.isShuttingDown,
    open,
    fail: (e) => session.shutdown(1, `Chrome failed: ${errorMessage(e)}`),
  });
}

export function startHtml(path: string, session: HtmlSession): HtmlApp {
  return screencastApp(path, path, session, async (geometry, theme, events) =>
    HtmlPage.open(await launchPage(session), pathToFileURL(path).href, geometry, theme, events),
  );
}
