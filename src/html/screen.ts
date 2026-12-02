import { display } from "../kitty.ts";
import { statusLine } from "../term.ts";
import { pngFits, type FrameGeometry } from "./geometry.ts";

const ESC = "\x1b";
const SYNC_START = `${ESC}[?2026h`;
const SYNC_END = `${ESC}[?2026l`;
const HOME = `${ESC}[H`;
// Unlike CSI J, CSI 2J also deletes the image.
const CLEAR_SCREEN = `${ESC}[2J`;
const ERASE_BELOW = `${ESC}[J`;
const cursorTo = (row: number, col: number) => `${ESC}[${row};${col}H`;

const IMAGE_ID = 1;
const PLACEMENT_ID = 1;
const QUIT_HINT = "Ctrl-C:quit";
const C1_CONTROLS = /[\x80-\x9f]/g;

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

export function frameEscape(pngBase64: string): string {
  return SYNC_START + HOME + display(IMAGE_ID, PLACEMENT_ID, pngBase64) + SYNC_END;
}

export function statusEscape(geometry: FrameGeometry, left: string): string {
  return cursorTo(geometry.screen.rows, 1) + statusLine(left.replace(C1_CONTROLS, "?"), QUIT_HINT, geometry.screen.cols);
}

export function resizeEscape(geometry: FrameGeometry, imageKept: boolean): string {
  return imageKept ? cursorTo(geometry.rows + 1, 1) + ERASE_BELOW : CLEAR_SCREEN;
}
