import stringWidth from "string-width";
import { deleteAll } from "./kitty.ts";
import type { CellSize, ScreenSize } from "./geometry.ts";
import type { ScrollDelta } from "./scheduler.ts";

const ESC = "\x1b";
const ALT_ENTER = `${ESC}[?1049h`;
const ALT_EXIT = `${ESC}[?1049l`;
const ALT_SCROLL = 1007;
const setMode = (mode: number) => `${ESC}[?${mode}h`;
const resetMode = (mode: number) => `${ESC}[?${mode}l`;
const HIDE_CURSOR = `${ESC}[?25l`;
const SHOW_CURSOR = `${ESC}[?25h`;
// CSI 2J wipes stored kitty images; only safe before the first transfer. Later frames use CSI 0J.
const CLEAR_SCREEN = `${ESC}[2J`;

export type Key =
  | { type: "quit" }
  | { type: "theme" }
  | { type: "scroll"; delta: ScrollDelta }
  | { type: "input"; input: Input };

export type Input = { type: "char"; char: string } | { type: "sequence"; params: string; final: string };

export type Keymap = (input: Input) => Key | null;

/** How a viewer takes input: the DEC private modes it sets while on the alternate screen, and its keymap. */
export interface Controls {
  modes: readonly number[];
  keymap: Keymap;
}

const MAX_CELL_PX = 1000;

const GFX_PROBE_ID = 31;

const KEY_CTRL_C = "\x03";
const KEY_CTRL_D = "\x04";
const KEY_CTRL_U = "\x15";
const OSC_INTRODUCER = 0x5d;
const DCS_INTRODUCER = 0x50;
const APC_INTRODUCER = 0x5f;
const PM_INTRODUCER = 0x5e;
const SOS_INTRODUCER = 0x58;
const KITTY_GRAPHICS_MARKER = 0x47;
const CELL_SIZE_REPORT = 6;
const ESC_BYTE = 0x1b;
const BEL_BYTE = 0x07;
const ST_FINAL_BYTE = 0x5c;
const CSI_INTRODUCER = 0x5b;
const SS3_INTRODUCER = 0x4f;

function validCellDimensionPx(n: number): boolean {
  return Number.isInteger(n) && n > 0 && n <= MAX_CELL_PX;
}

/**
 * An unterminated OSC/DCS/APC would pile up input and kill keys permanently
 * (raw mode swallows even Ctrl-C), so lingerers are dropped and resynced.
 */
const MAX_PENDING_BYTES = 256;
const RESYNC_MS = 200;

function stringTerminatorEnd(buf: Buffer, from: number): number {
  for (let j = from; j < buf.length; j++) {
    if (buf[j] === BEL_BYTE) return j + 1;
    if (buf[j] === ESC_BYTE && buf[j + 1] === ST_FINAL_BYTE) return j + 2;
  }
  return -1;
}

function isFinalByte(b: number): boolean {
  return b >= 0x40 && b <= 0x7e;
}

export function sanitizeTerminalBlock(s: string): string {
  return s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "?");
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function truncateToDisplayWidth(
  text: string,
  maxDisplayWidth: number,
): { text: string; displayWidth: number } {
  let truncatedText = "";
  let displayWidth = 0;
  for (const { segment } of graphemes.segment(text)) {
    const segmentWidth = stringWidth(segment);
    if (displayWidth + segmentWidth > maxDisplayWidth) break;
    truncatedText += segment;
    displayWidth += segmentWidth;
  }
  return { text: truncatedText, displayWidth };
}

export function statusLine(left: string, right: string, cols: number): string {
  const { text, displayWidth: leftW } = truncateToDisplayWidth(left.replace(/[\x00-\x1f\x7f]/g, "?"), cols);
  const rightW = stringWidth(right);
  const line =
    leftW + 1 + rightW <= cols
      ? text + " ".repeat(cols - leftW - rightW) + right
      : text + " ".repeat(cols - leftW);
  return `${ESC}[7m${line}${ESC}[0m`;
}

export function markdownKeys(input: Input): Key | null {
  if (input.type === "sequence") {
    if (input.final === "A") return { type: "scroll", delta: { kind: "lines", n: -1 } };
    if (input.final === "B") return { type: "scroll", delta: { kind: "lines", n: 1 } };
    return null;
  }
  switch (input.char) {
    case "q":
    case KEY_CTRL_C:
      return { type: "quit" };
    case "t":
      return { type: "theme" };
    case " ":
    case KEY_CTRL_D:
      return { type: "scroll", delta: { kind: "halfpage", dir: 1 } };
    case KEY_CTRL_U:
      return { type: "scroll", delta: { kind: "halfpage", dir: -1 } };
    case "g":
      return { type: "scroll", delta: { kind: "top" } };
    case "G":
      return { type: "scroll", delta: { kind: "bottom" } };
    default:
      return null;
  }
}

export const markdownControls: Controls = { modes: [ALT_SCROLL], keymap: markdownKeys };

export class Term {
  private alt = false;
  private buffer = Buffer.alloc(0);
  private readonly decoder = new TextDecoder();
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private keyHandler: ((k: Key) => void) | null = null;
  private resizeHandler: (() => void) | null = null;
  private reportHandler: ((params: number[]) => void) | null = null;
  private kittyGraphicsReplyHandler: (() => void) | null = null;
  private primaryDaReplyHandler: (() => void) | null = null;

  constructor(private readonly controls: Controls = markdownControls) {}

  size(): ScreenSize {
    return { cols: process.stdout.columns, rows: process.stdout.rows };
  }

  write(data: string): void {
    process.stdout.write(data);
  }

  writeAndWait(data: string): Promise<void> {
    return new Promise((resolve) => process.stdout.write(data, () => resolve()));
  }

  enableInput(): void {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", (chunk: Buffer) => this.feed(chunk));
    process.stdout.on("resize", () => this.resizeHandler?.());
  }

  onKey(cb: (k: Key) => void): void {
    this.keyHandler = cb;
  }

  onResizeEvent(cb: () => void): void {
    this.resizeHandler = cb;
  }

  queryCellSize(timeoutMs: number): Promise<CellSize | null> {
    return new Promise((resolve) => {
      const finish = (v: CellSize | null) => {
        if (this.reportHandler === handler) this.reportHandler = null;
        clearTimeout(timer);
        resolve(v);
      };
      const handler = (params: number[]) => {
        if (params[0] === CELL_SIZE_REPORT && params.length >= 3) {
          const cellHpx = params[1]!;
          const cellWpx = params[2]!;
          finish(
            validCellDimensionPx(cellHpx) && validCellDimensionPx(cellWpx)
              ? { cellHpx, cellWpx }
              : null,
          );
        }
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      this.reportHandler = handler;
      this.write(`${ESC}[16t`);
    });
  }

  queryKittyGraphics(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (v: boolean) => {
        this.kittyGraphicsReplyHandler = null;
        this.primaryDaReplyHandler = null;
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.kittyGraphicsReplyHandler = () => finish(true);
      this.primaryDaReplyHandler = () => finish(false);
      this.write(`${ESC}_Gi=${GFX_PROBE_ID},s=1,v=1,a=q,t=d,f=24;AAAA${ESC}\\${ESC}[c`);
    });
  }

  private feed(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let i = 0;
    const buf = this.buffer;
    while (i < buf.length) {
      if (buf[i] !== ESC_BYTE) {
        const end = buf.indexOf(ESC_BYTE, i);
        const text = buf.subarray(i, end === -1 ? buf.length : end);
        for (const char of this.decoder.decode(text, { stream: true })) this.input({ type: "char", char });
        i += text.length;
        continue;
      }
      if (i + 1 >= buf.length) break;
      const kind = buf[i + 1]!;
      if (kind === CSI_INTRODUCER) {
        // Malformed CSI consumes only ESC so an embedded Ctrl-C can still quit.
        let j = i + 2;
        while (j < buf.length && buf[j]! >= 0x20 && buf[j]! <= 0x3f) j++;
        if (j >= buf.length) break;
        if (!isFinalByte(buf[j]!)) {
          i += 1;
          continue;
        }
        this.handleCsi(buf.toString("latin1", i + 2, j), buf[j]!);
        i = j + 1;
      } else if (kind === SS3_INTRODUCER) {
        if (i + 2 >= buf.length) break;
        if (!isFinalByte(buf[i + 2]!)) {
          i += 1;
          continue;
        }
        this.input({ type: "sequence", params: "", final: String.fromCharCode(buf[i + 2]!) });
        i += 3;
      } else if (
        kind === OSC_INTRODUCER ||
        kind === DCS_INTRODUCER ||
        kind === APC_INTRODUCER ||
        kind === PM_INTRODUCER ||
        kind === SOS_INTRODUCER
      ) {
        const end = stringTerminatorEnd(buf, i + 2);
        if (end === -1) break;
        if (kind === APC_INTRODUCER && buf[i + 2] === KITTY_GRAPHICS_MARKER) {
          this.kittyGraphicsReplyHandler?.();
        }
        i = end;
      } else {
        i += 1;
      }
    }
    this.buffer = buf.subarray(i);
    this.scheduleResync();
  }

  private scheduleResync(): void {
    if (this.resyncTimer) clearTimeout(this.resyncTimer);
    this.resyncTimer = null;
    if (this.buffer.length === 0) return;
    if (this.buffer.length > MAX_PENDING_BYTES) {
      this.buffer = Buffer.alloc(0);
      return;
    }
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null;
      this.buffer = Buffer.alloc(0);
    }, RESYNC_MS);
    this.resyncTimer.unref();
  }

  private handleCsi(paramStr: string, final: number): void {
    const ch = String.fromCharCode(final);
    if (ch === "t") {
      const params = paramStr.split(";").map((n) => Number(n));
      this.reportHandler?.(params);
      return;
    }
    if (ch === "c") {
      this.primaryDaReplyHandler?.();
      return;
    }
    this.input({ type: "sequence", params: paramStr, final: ch });
  }

  private input(input: Input): void {
    const key = this.controls.keymap(input);
    if (key) this.keyHandler?.(key);
  }

  enterAltScreen(): void {
    this.alt = true;
    this.write(ALT_ENTER + this.controls.modes.map(setMode).join("") + HIDE_CURSOR + CLEAR_SCREEN);
  }

  // Pausing still matters: keys typed while Chrome closes are left for the shell.
  restore(): void {
    const modes = this.controls.modes.toReversed().map(resetMode).join("");
    if (this.alt) this.write(deleteAll() + SHOW_CURSOR + modes + ALT_EXIT);
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }
}
