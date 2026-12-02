import { basename, dirname, relative } from "node:path";
import { pageScale, pngFits, resolveFrameGeometry, sameImage, type CellSize, type FrameGeometry } from "./geometry.ts";
import { keyEvents, Mouse, parseMouse } from "./input.ts";
import { filePath, type DialogType, type Page, type PageEvents } from "./page.ts";
import { frameEscape, resizeEscape, statusEscape, type Input, type Terminal } from "./terminal.ts";

const KEY_NAMES: Record<string, string> = { "\x03": "Ctrl-C" };

function quitHint(quitKeys: string): string {
  return `${Array.from(quitKeys, (key) => KEY_NAMES[key] ?? key).join("/")}:quit`;
}

function dialogNotice(type: DialogType, message: string): string {
  const text = message.replace(/\s+/g, " ").trim();
  return text ? `${type}: ${text}` : type;
}

function linkName(url: string, dir: string): string {
  const path = filePath(url);
  return path === null ? url : relative(dir, path) || ".";
}

export class FrameGate {
  private geometry: FrameGeometry;
  private last: string | null = null;

  constructor(geometry: FrameGeometry) {
    this.geometry = geometry;
  }

  expect(geometry: FrameGeometry): void {
    this.geometry = geometry;
    this.last = null;
  }

  accept(pngBase64: string): boolean {
    if (!pngFits(pngBase64, this.geometry) || pngBase64 === this.last) return false;
    this.last = pngBase64;
    return true;
  }
}

export type ViewedPage = Pick<Page, "resize" | "mouse" | "key" | "reload">;

export interface ViewerDeps {
  terminal: Pick<Terminal, "quitKeys" | "size" | "write" | "writeAndWait">;
  cell: CellSize;
  path: string;
  frameBytes: number | null;
  open(geometry: FrameGeometry, events: PageEvents): Promise<ViewedPage>;
  isShuttingDown(): boolean;
  fail(error: unknown): Promise<never>;
}

export class Viewer {
  private readonly deps: ViewerDeps;
  private readonly scale: number;
  private readonly quitHint: string;
  private geometry: FrameGeometry;
  private readonly gate: FrameGate;
  private readonly page: Promise<ViewedPage>;
  private ready: ViewedPage | null = null;
  private readonly mouse = new Mouse((event) => void this.ready?.mouse(event));
  private pageWork: Promise<void> = Promise.resolve();
  private resizePending = false;
  private reloadPending = false;
  private document: string;
  private showsWatchedFile = true;
  private following = false;
  private notice = "";

  constructor(deps: ViewerDeps) {
    this.deps = deps;
    this.document = basename(deps.path);
    this.quitHint = quitHint(deps.terminal.quitKeys);
    this.scale = pageScale(deps.cell);
    this.geometry = this.measure(deps.cell);
    this.gate = new FrameGate(this.geometry);
    this.write(this.status());
    this.page = deps.open(this.geometry, {
      frame: (png) => this.show(png),
      blocked: (url) => this.notify(`blocked ${linkName(url, dirname(deps.path))}`),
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

  input(input: Input): void {
    const page = this.ready;
    if (!page) return;
    const mouse = parseMouse(input);
    if (mouse) this.mouse.report(mouse, this.geometry);
    else for (const event of keyEvents(input)) void page.key(event);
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

  private enqueue(apply: (page: ViewedPage) => Promise<void>): void {
    this.pageWork = this.pageWork.then(async () => {
      try {
        await apply(await this.page);
      } catch (e) {
        await this.deps.fail(e);
      }
    });
  }

  private async show(pngBase64: string): Promise<void> {
    if (this.deps.isShuttingDown() || !this.gate.accept(pngBase64)) return;
    await this.deps.terminal.writeAndWait(frameEscape(pngBase64));
  }

  private navigated(url: string): void {
    const path = filePath(url);
    this.showsWatchedFile = path === this.deps.path;
    this.following = false;
    this.document = path === null ? url : basename(path);
    this.write(this.status());
  }

  private notify(text: string): void {
    this.notice = text;
    this.write(this.status());
  }

  private status(): string {
    const parts = [this.document, this.following ? "follow" : "", this.notice];
    return statusEscape(this.geometry, parts.filter(Boolean).join("  "), this.quitHint);
  }

  private write(data: string): void {
    if (!this.deps.isShuttingDown()) this.deps.terminal.write(data);
  }

  private measure(cell: CellSize): FrameGeometry {
    return resolveFrameGeometry(this.deps.terminal.size(), cell, this.scale, this.deps.frameBytes);
  }
}
