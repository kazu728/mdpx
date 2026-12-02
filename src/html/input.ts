import type { Protocol } from "puppeteer-core";
import type { Input } from "../term.ts";
import type { FrameGeometry } from "./geometry.ts";

export type MouseEvent = Protocol.Input.DispatchMouseEventRequest;
export type KeyEvent = Protocol.Input.DispatchKeyEventRequest;

type Button = "left" | "middle" | "right";

const SGR_BUTTONS = ["left", "middle", "right", null] as const;
const BUTTON_BITS: Record<Button, number> = { left: 1, right: 2, middle: 4 };
const PRESSABLE = Object.keys(BUTTON_BITS) as Button[];
const MOTION = 32;
const WHEEL = 64;
const EXTRA_BUTTONS = 128;
const WHEEL_STEPS = [
  [0, -1],
  [0, 1],
  [-1, 0],
  [1, 0],
] as const;

/** An SGR mouse report. With mode 1016 the position is in the terminal's pixels from the top left. */
export type MouseReport =
  | { kind: "press" | "release"; button: Button; x: number; y: number }
  | { kind: "move"; button: Button | null; x: number; y: number }
  | { kind: "wheel"; dx: number; dy: number; x: number; y: number };

const SGR_MOUSE = /^<(\d+);(\d+);(\d+)$/;

export function parseMouse(input: Input): MouseReport | null {
  if (input.type !== "sequence" || (input.final !== "M" && input.final !== "m")) return null;
  const match = SGR_MOUSE.exec(input.params);
  if (!match) return null;
  const [code, x, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (code & EXTRA_BUTTONS) return null;
  if (code & WHEEL) {
    const [dx, dy] = WHEEL_STEPS[code & 3]!;
    return input.final === "M" ? { kind: "wheel", dx, dy, x, y } : null;
  }
  const button = SGR_BUTTONS[code & 3]!;
  if (code & MOTION) return { kind: "move", button, x, y };
  if (!button) return null;
  return { kind: input.final === "M" ? "press" : "release", button, x, y };
}

const BATCH_MS = 16;

function firstButton(buttons: number): Button | "none" {
  return PRESSABLE.find((b) => buttons & BUTTON_BITS[b]) ?? "none";
}

/**
 * Reports outside the image, the status line among them, are not the page's. Moves and wheel turns
 * are sent at most once per batch, since a trackpad reports hundreds of them for one gesture.
 */
export class Mouse {
  private readonly dispatch: (event: MouseEvent) => void;
  private buttons = 0;
  private move: { x: number; y: number } | null = null;
  private wheel = { x: 0, y: 0, deltaX: 0, deltaY: 0 };
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(dispatch: (event: MouseEvent) => void) {
    this.dispatch = dispatch;
  }

  report(report: MouseReport, geometry: FrameGeometry): void {
    if (report.x >= geometry.widthPx || report.y >= geometry.heightPx) return;
    const x = report.x / geometry.scale;
    const y = report.y / geometry.scale;
    switch (report.kind) {
      case "wheel": {
        const { cellWpx, cellHpx } = geometry.cell;
        this.wheel = {
          x,
          y,
          deltaX: this.wheel.deltaX + (report.dx * cellWpx) / geometry.scale,
          deltaY: this.wheel.deltaY + (report.dy * cellHpx) / geometry.scale,
        };
        return this.schedule();
      }
      case "move":
        // A release outside the pane may never be reported, so a move without the button ends the drag.
        if (!report.button && this.buttons) {
          this.flush();
          for (const button of PRESSABLE) if (this.buttons & BUTTON_BITS[button]) this.release(button, x, y);
        }
        this.move = { x, y };
        return this.schedule();
      // Chrome ends a drag where the last move left it, so the moves held back go first, and a
      // release first moves to where the button came up.
      case "press":
        if (this.buttons & BUTTON_BITS[report.button]) return;
        this.flush();
        return this.press(report.button, x, y);
      case "release":
        if (!(this.buttons & BUTTON_BITS[report.button])) return;
        this.move = { x, y };
        this.flush();
        return this.release(report.button, x, y);
    }
  }

  private press(button: Button, x: number, y: number): void {
    this.buttons |= BUTTON_BITS[button];
    this.dispatch({ type: "mousePressed", x, y, button, buttons: this.buttons, clickCount: 1 });
  }

  private release(button: Button, x: number, y: number): void {
    this.buttons &= ~BUTTON_BITS[button];
    this.dispatch({ type: "mouseReleased", x, y, button, buttons: this.buttons, clickCount: 1 });
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => this.flush(), BATCH_MS).unref();
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.move) {
      this.dispatch({ type: "mouseMoved", ...this.move, button: firstButton(this.buttons), buttons: this.buttons });
      this.move = null;
    }
    const { x, y, deltaX, deltaY } = this.wheel;
    if (deltaX || deltaY) this.dispatch({ type: "mouseWheel", x, y, deltaX, deltaY });
    this.wheel = { x, y, deltaX: 0, deltaY: 0 };
  }
}

/** Runtime.evaluate reaches the page apart from Input.dispatch*, so a barrier waits for the input before it to land. */
export class InputQueue {
  private landed: Promise<void> = Promise.resolve();
  private held = 0;

  send(dispatch: () => Promise<void> | undefined): void {
    if (this.held) return this.barrier(async () => dispatch());
    this.landed = Promise.all([this.landed, dispatch()]).then(() => {});
  }

  barrier(step: () => Promise<void>): void {
    this.held++;
    this.landed = this.landed.then(step).finally(() => this.held--);
  }
}

function namedKey(key: string, keyCode: number, text?: string, code = key): KeyEvent[] {
  const base = { key, code, windowsVirtualKeyCode: keyCode };
  return [text ? { type: "keyDown", ...base, text } : { type: "rawKeyDown", ...base }, { type: "keyUp", ...base }];
}

const ENTER = namedKey("Enter", 13, "\r");
const SPACE = namedKey(" ", 32, " ", "Space");
const TAB = namedKey("Tab", 9);
const BACKSPACE = namedKey("Backspace", 8);
const ARROWS: Record<string, KeyEvent[]> = {
  A: namedKey("ArrowUp", 38),
  B: namedKey("ArrowDown", 40),
  C: namedKey("ArrowRight", 39),
  D: namedKey("ArrowLeft", 37),
};
const PAGE_KEYS: Record<string, KeyEvent[]> = { "5": namedKey("PageUp", 33), "6": namedKey("PageDown", 34) };
const CHAR_KEYS: Record<string, KeyEvent[]> = { "\r": ENTER, " ": SPACE, "\t": TAB, "\x7f": BACKSPACE, "\b": BACKSPACE };
const CONTROL = /^\p{Cc}$/u;
const CTRL_LETTER = /^[\x01-\x1a]$/;
const CDP_CTRL = 2;

function ctrlKey(char: string): KeyEvent[] {
  const letter = String.fromCharCode(char.charCodeAt(0) + 0x60);
  const keyCode = char.charCodeAt(0) + 0x40;
  const base = { key: letter, code: `Key${letter.toUpperCase()}`, windowsVirtualKeyCode: keyCode, modifiers: CDP_CTRL };
  return [{ type: "rawKeyDown", ...base }, { type: "keyUp", ...base }];
}

export function keyEvents(input: Input): KeyEvent[] {
  if (input.type === "sequence") {
    if (input.final === "~") return PAGE_KEYS[input.params.split(";")[0]!] ?? [];
    return ARROWS[input.final] ?? [];
  }
  const { char } = input;
  if (CHAR_KEYS[char]) return CHAR_KEYS[char];
  if (CTRL_LETTER.test(char)) return ctrlKey(char);
  if (CONTROL.test(char)) return [];
  return [
    { type: "keyDown", key: char, text: char },
    { type: "keyUp", key: char },
  ];
}
