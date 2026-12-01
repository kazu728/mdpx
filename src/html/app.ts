import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Chrome } from "../chrome.ts";
import { detectFileTransferBytes, type CellSize } from "../geometry.ts";
import type { Input, Key, Term } from "../term.ts";
import { resolveFrameGeometry, sameImage, type FrameGeometry } from "./geometry.ts";
import { HtmlPage, launchOptions, type DialogType, type PageEvents } from "./page.ts";
import { FrameGate, frameEscape, resizeEscape, statusEscape } from "./screen.ts";

const SCALE = 2;
const KEY_CTRL_C = 0x03;

/** Ctrl-C quits. Every other key is left for the page. */
export function htmlKeys(input: Input): Key | null {
  return input.type === "byte" && input.byte === KEY_CTRL_C ? { type: "quit" } : null;
}

function fileName(url: string): string {
  try {
    return basename(fileURLToPath(url));
  } catch {
    return url;
  }
}

function dialogNotice(type: DialogType, message: string): string {
  const text = message.replace(/\s+/g, " ").trim();
  return text ? `${type}: ${text}` : type;
}

export interface ScreencastPage {
  resize(geometry: FrameGeometry): Promise<void>;
}

export interface HtmlAppDeps {
  term: Pick<Term, "size" | "write" | "writeAndWait">;
  cell: CellSize;
  filename: string;
  frameBytes: number | null;
  open(geometry: FrameGeometry, events: PageEvents): Promise<ScreencastPage>;
  isShuttingDown(): boolean;
  fail(error: unknown): Promise<never>;
}

export class HtmlApp {
  private geometry: FrameGeometry;
  private readonly gate: FrameGate;
  private readonly page: Promise<ScreencastPage>;
  private resizing: Promise<void> = Promise.resolve();
  private resizePending = false;
  private document: string;
  private notice = "";

  constructor(private readonly deps: HtmlAppDeps) {
    this.document = deps.filename;
    this.geometry = this.measure(deps.cell);
    this.gate = new FrameGate(this.geometry);
    this.write(this.status());
    this.page = deps.open(this.geometry, {
      frame: (png) => this.show(png),
      blocked: (url) => this.notify(`blocked ${url}`),
      navigated: (url) => this.navigated(url),
      dialog: (type, message) => this.notify(dialogNotice(type, message)),
    });
    this.page.catch((e) => deps.fail(e));
  }

  resize(cell: CellSize): void {
    const previous = this.geometry;
    this.geometry = this.measure(cell);
    const kept = sameImage(previous, this.geometry);
    if (!kept) this.gate.expect(this.geometry);
    this.write(resizeEscape(this.geometry, kept) + this.status());
    if (kept) return;
    this.resizePending = true;
    this.resizing = this.resizing.then(() => this.applyResize());
  }

  private async applyResize(): Promise<void> {
    try {
      const page = await this.page;
      if (!this.resizePending) return;
      this.resizePending = false;
      await page.resize(this.geometry);
    } catch (e) {
      await this.deps.fail(e);
    }
  }

  private async show(pngBase64: string): Promise<void> {
    if (this.deps.isShuttingDown() || !this.gate.accept(pngBase64)) return;
    await this.deps.term.writeAndWait(frameEscape(pngBase64));
  }

  private navigated(url: string): void {
    this.document = fileName(url);
    this.write(this.status());
  }

  private notify(text: string): void {
    this.notice = text;
    this.write(this.status());
  }

  private status(): string {
    return statusEscape(this.geometry, [this.document, this.notice].filter(Boolean).join("  "));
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

export function startHtml(path: string, session: HtmlSession): HtmlApp {
  const { chrome } = session;
  return new HtmlApp({
    term: session.term,
    cell: session.cell,
    filename: basename(path),
    frameBytes: detectFileTransferBytes(),
    isShuttingDown: session.isShuttingDown,
    async open(geometry, events) {
      const browserPage = await chrome
        .launch(launchOptions(SCALE))
        .catch((e) => session.shutdown(1, `cannot launch Chrome (${chrome.executablePath}): ${errorMessage(e)}`));
      browserPage.browser().once("disconnected", () => void session.shutdown(1, "Chrome exited"));
      return HtmlPage.open(browserPage, pathToFileURL(path).href, geometry, events);
    },
    fail: (e) => session.shutdown(1, `Chrome failed: ${errorMessage(e)}`),
  });
}
