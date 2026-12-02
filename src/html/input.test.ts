import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { Term, type Input } from "../term.ts";
import { FakeTerminal } from "../test-terminal.ts";
import { htmlControls } from "./app.ts";
import { resolveFrameGeometry } from "./geometry.ts";
import { keyEvents, Mouse, parseMouse, type KeyEvent, type MouseEvent, type MouseReport } from "./input.ts";

const ESC = "\x1b";
const CELL = { cellWpx: 14, cellHpx: 31 };
const G = resolveFrameGeometry({ cols: 104, rows: 33 }, CELL, 2, null);

function read(...chunks: (string | Buffer)[]): Input[] {
  const inputs: Input[] = [];
  const terminal = new FakeTerminal();
  const term = new Term(htmlControls, terminal.stdin, terminal.stdout);
  term.enableInput();
  term.onKey((k) => void (k.type === "input" && inputs.push(k.input)));
  for (const chunk of chunks) terminal.type(chunk);
  return inputs;
}

const sgr = (code: number, x: number, y: number, final = "M") => `${ESC}[<${code};${x};${y}${final}`;

describe("parseMouse", () => {
  test("reads SGR reports at pixel positions: press, release, drag, move and wheel", () => {
    const reports = read(
      sgr(0, 200, 300),
      sgr(32, 210, 300),
      sgr(0, 220, 301, "m"),
      sgr(35, 1455, 991),
      sgr(2, 5, 6),
      sgr(1, 5, 6, "m"),
      sgr(64, 7, 8),
      sgr(65, 7, 8),
      sgr(66, 7, 8),
      sgr(67, 7, 8),
    ).map(parseMouse);
    assert.deepEqual(reports, [
      { kind: "press", button: "left", x: 200, y: 300 },
      { kind: "move", button: "left", x: 210, y: 300 },
      { kind: "release", button: "left", x: 220, y: 301 },
      { kind: "move", button: null, x: 1455, y: 991 },
      { kind: "press", button: "right", x: 5, y: 6 },
      { kind: "release", button: "middle", x: 5, y: 6 },
      { kind: "wheel", dx: 0, dy: -1, x: 7, y: 8 },
      { kind: "wheel", dx: 0, dy: 1, x: 7, y: 8 },
      { kind: "wheel", dx: -1, dy: 0, x: 7, y: 8 },
      { kind: "wheel", dx: 1, dy: 0, x: 7, y: 8 },
    ]);
  });

  test("a report split across reads is put back together", () => {
    const whole = sgr(32, 1234, 567);
    for (let at = 1; at < whole.length; at++) {
      assert.deepEqual(read(whole.slice(0, at), whole.slice(at)).map(parseMouse), [
        { kind: "move", button: "left", x: 1234, y: 567 },
      ]);
    }
    assert.deepEqual(read(`${ESC}[<0;1`, "0;2", "0M", `${ESC}[<0;10;20m`).map(parseMouse), [
      { kind: "press", button: "left", x: 10, y: 20 },
      { kind: "release", button: "left", x: 10, y: 20 },
    ]);
  });

  test("Shift, Alt and Ctrl do not change the button", () => {
    assert.deepEqual(read(sgr(4 | 8 | 16, 1, 2)).map(parseMouse), [{ kind: "press", button: "left", x: 1, y: 2 }]);
  });

  test("other sequences, extra buttons and legacy reports are not mouse reports", () => {
    assert.deepEqual(read(`${ESC}[A`, `${ESC}[5~`, sgr(128, 1, 2), sgr(3, 1, 2), `${ESC}[M !!`, `${ESC}[<0;1M`, "x").map(parseMouse), Array(10).fill(null));
  });
});

describe("Mouse", () => {
  let sent: MouseEvent[];
  let mouse: Mouse;
  const report = (r: MouseReport) => mouse.report(r, G);
  const move = (x: number, y: number, button: "left" | null = null) => report({ kind: "move", button, x, y });

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] });
    sent = [];
    mouse = new Mouse((e) => void sent.push(e));
  });

  afterEach(() => {
    mock.timers.reset();
  });

  test("moves within 16ms become one move to the last position, in CSS px", () => {
    for (let x = 100; x < 200; x += 2) move(x, 300);
    assert.deepEqual(sent, []);
    mock.timers.tick(16);
    assert.deepEqual(sent, [{ type: "mouseMoved", x: 99, y: 150, button: "none", buttons: 0 }]);
    mock.timers.tick(100);
    assert.equal(sent.length, 1);
    move(10, 20);
    mock.timers.tick(16);
    assert.deepEqual(sent.at(-1), { type: "mouseMoved", x: 5, y: 10, button: "none", buttons: 0 });
  });

  test("wheel turns within 16ms add up; each scrolls one cell", () => {
    for (let i = 0; i < 5; i++) report({ kind: "wheel", dx: 0, dy: 1, x: 40, y: 60 });
    report({ kind: "wheel", dx: 0, dy: -1, x: 40, y: 60 });
    report({ kind: "wheel", dx: 1, dy: 0, x: 40, y: 60 });
    mock.timers.tick(16);
    assert.deepEqual(sent, [{ type: "mouseWheel", x: 20, y: 30, deltaX: 7, deltaY: 4 * 15.5 }]);
  });

  test("moves and wheel turns held back go to the page before a press or a release", () => {
    move(100, 100);
    report({ kind: "wheel", dx: 0, dy: 1, x: 100, y: 100 });
    report({ kind: "press", button: "left", x: 100, y: 100 });
    move(150, 100, "left");
    move(200, 100, "left");
    report({ kind: "release", button: "left", x: 210, y: 100 });
    assert.deepEqual(sent, [
      { type: "mouseMoved", x: 50, y: 50, button: "none", buttons: 0 },
      { type: "mouseWheel", x: 50, y: 50, deltaX: 0, deltaY: 15.5 },
      { type: "mousePressed", x: 50, y: 50, button: "left", buttons: 1, clickCount: 1 },
      { type: "mouseMoved", x: 105, y: 50, button: "left", buttons: 1 },
      { type: "mouseReleased", x: 105, y: 50, button: "left", buttons: 0, clickCount: 1 },
    ]);
    mock.timers.tick(16);
    assert.equal(sent.length, 5);
  });

  test("a move without the button while it is held releases it there, after the drag's last move", () => {
    report({ kind: "press", button: "left", x: 100, y: 100 });
    move(400, 100, "left");
    move(30, 500);
    assert.deepEqual(sent.slice(1), [
      { type: "mouseMoved", x: 200, y: 50, button: "left", buttons: 1 },
      { type: "mouseReleased", x: 15, y: 250, button: "left", buttons: 0, clickCount: 1 },
    ]);
    mock.timers.tick(16);
    assert.deepEqual(sent.at(-1), { type: "mouseMoved", x: 15, y: 250, button: "none", buttons: 0 });
    move(40, 500);
    mock.timers.tick(16);
    assert.equal(sent.filter((e) => e.type === "mouseReleased").length, 1);
  });

  test("buttons held together are all named while dragging and all released", () => {
    report({ kind: "press", button: "left", x: 10, y: 10 });
    report({ kind: "press", button: "right", x: 10, y: 10 });
    report({ kind: "press", button: "right", x: 10, y: 10 });
    move(20, 10, "left");
    mock.timers.tick(16);
    move(30, 10);
    assert.deepEqual(sent.map((e) => [e.type, e.button, e.buttons]), [
      ["mousePressed", "left", 1],
      ["mousePressed", "right", 3],
      ["mouseMoved", "left", 3],
      ["mouseReleased", "left", 2],
      ["mouseReleased", "right", 0],
    ]);
  });

  test("reports outside the image, the status line included, do not reach the page", () => {
    const statusRow = (G.screen.rows - 1) * CELL.cellHpx;
    report({ kind: "press", button: "left", x: 10, y: statusRow });
    report({ kind: "release", button: "left", x: 10, y: statusRow });
    report({ kind: "wheel", dx: 0, dy: 1, x: 10, y: G.heightPx });
    move(G.widthPx, 10);
    mock.timers.tick(16);
    assert.deepEqual(sent, []);
    report({ kind: "release", button: "left", x: 10, y: 10 });
    assert.deepEqual(sent, []);
    move(G.widthPx - 1, G.heightPx - 1);
    mock.timers.tick(16);
    assert.deepEqual(sent.at(-1), { type: "mouseMoved", x: 727.5, y: 495.5, button: "none", buttons: 0 });
  });
});

describe("keyEvents", () => {
  const keys = (...chunks: string[]) => read(...chunks).map(keyEvents);
  const named = (key: string, keyCode: number, text?: string, code = key): KeyEvent[] => {
    const base = { key, code, windowsVirtualKeyCode: keyCode };
    return [text ? { type: "keyDown", ...base, text } : { type: "rawKeyDown", ...base }, { type: "keyUp", ...base }];
  };
  const typed = (char: string): KeyEvent[] => [
    { type: "keyDown", key: char, text: char },
    { type: "keyUp", key: char },
  ];

  test("characters are typed as they are", () => {
    assert.deepEqual(keys("aZ", "é", "あ😀"), [typed("a"), typed("Z"), typed("é"), typed("あ"), typed("😀")]);
  });

  test("Enter, Space, Tab, Backspace, the arrows and Page Up / Page Down are pressed as keys", () => {
    assert.deepEqual(keys("\r", " ", "\t", "\x7f", "\b", `${ESC}[A`, `${ESC}[B`, `${ESC}[C`, `${ESC}[D`, `${ESC}OA`, `${ESC}[1;5D`, `${ESC}[5~`, `${ESC}[6~`), [
      named("Enter", 13, "\r"),
      named(" ", 32, " ", "Space"),
      named("Tab", 9),
      named("Backspace", 8),
      named("Backspace", 8),
      named("ArrowUp", 38),
      named("ArrowDown", 40),
      named("ArrowRight", 39),
      named("ArrowLeft", 37),
      named("ArrowUp", 38),
      named("ArrowLeft", 37),
      named("PageUp", 33),
      named("PageDown", 34),
    ]);
  });

  test("Ctrl with a letter is pressed as such", () => {
    const base = { key: "d", code: "KeyD", windowsVirtualKeyCode: 68, modifiers: 2 };
    assert.deepEqual(keys("\x04"), [[{ type: "rawKeyDown", ...base }, { type: "keyUp", ...base }]]);
  });

  test("other control keys and sequences are not given to the page", () => {
    assert.deepEqual(keys("\x00", "\x1f", `${ESC}[H`, `${ESC}[3~`, `${ESC}OP`, `${ESC}[Z`, sgr(0, 1, 2)), Array(7).fill([]));
  });
});
