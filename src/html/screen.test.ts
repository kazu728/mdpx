import { describe, expect, test } from "bun:test";
import { resolveFrameGeometry } from "./geometry.ts";
import { FrameGate, frameEscape, resizeEscape, statusEscape } from "./screen.ts";
import { fakePng } from "./test-png.ts";

const ESC = "\x1b";
const CELL = { cellWpx: 14, cellHpx: 31 };
const G = resolveFrameGeometry({ cols: 104, rows: 33 }, CELL, 2, null);
const SMALLER = resolveFrameGeometry({ cols: 80, rows: 25 }, CELL, 2, null);

function commands(escape: string): { keys: Record<string, string>; payload: string }[] {
  return [...escape.matchAll(/\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/g)].map((m) => ({
    keys: Object.fromEntries(m[1]!.split(",").map((kv) => kv.split("="))),
    payload: m[2] ?? "",
  }));
}

describe("FrameGate", () => {
  test("sends only frames the size of the image, and never the same frame twice in a row", () => {
    const gate = new FrameGate(G);
    const a = fakePng(G.widthPx, G.heightPx, "a");
    const b = fakePng(G.widthPx, G.heightPx, "b");
    expect(gate.accept(fakePng(G.widthPx, G.heightPx - 1, "a"))).toBe(false);
    expect(gate.accept(fakePng(G.widthPx / 2, G.heightPx / 2, "a"))).toBe(false);
    expect(gate.accept(a)).toBe(true);
    expect(gate.accept(a)).toBe(false);
    expect(gate.accept(b)).toBe(true);
    expect(gate.accept(a)).toBe(true);
  });

  test("after a resize, frames of the old size are dropped and the first new one is sent even if it repeats", () => {
    const gate = new FrameGate(G);
    const old = fakePng(G.widthPx, G.heightPx, "a");
    expect(gate.accept(old)).toBe(true);
    gate.expect(SMALLER);
    expect(gate.accept(old)).toBe(false);
    const fresh = fakePng(SMALLER.widthPx, SMALLER.heightPx, "a");
    expect(gate.accept(fresh)).toBe(true);
    expect(gate.accept(fresh)).toBe(false);
    gate.expect(SMALLER);
    expect(gate.accept(fresh)).toBe(true);
  });
});

describe("frameEscape", () => {
  test("replaces one fixed image and placement at the top left, in one synchronized update", () => {
    const png = "A".repeat(4096 * 2 + 10);
    const escape = frameEscape(png);
    expect(escape.startsWith(`${ESC}[?2026h${ESC}[H${ESC}_G`)).toBe(true);
    expect(escape.endsWith(`${ESC}\\${ESC}[?2026l`)).toBe(true);
    const chunks = commands(escape);
    expect(chunks.map((c) => c.payload).join("")).toBe(png);
    expect(chunks.map((c) => c.keys)).toStrictEqual([
      { a: "T", f: "100", t: "d", i: "1", p: "1", C: "1", q: "2", m: "1" },
      { m: "1" },
      { m: "0" },
    ]);
    expect(commands(frameEscape("Zm9v"))[0]!.keys).toMatchObject({ i: "1", p: "1" });
  });
});

describe("statusEscape", () => {
  test("fills the last row with the file name and notice, cut to the width and with control characters defused", () => {
    const escape = statusEscape(SMALLER, "page.html  blocked https://example.com/\x1b[31m\u009b2J");
    expect(escape.startsWith(`${ESC}[25;1H${ESC}[7m`)).toBe(true);
    const line = escape.slice(`${ESC}[25;1H${ESC}[7m`.length, -`${ESC}[0m`.length);
    expect(line).toHaveLength(80);
    expect(line).toStartWith("page.html  blocked https://example.com/?[31m?2J");
    expect(line).toEndWith("Ctrl-C:quit");
    const narrow = statusEscape(resolveFrameGeometry({ cols: 12, rows: 5 }, CELL, 2, null), "a-long-file-name.html");
    expect(narrow).toContain(`${ESC}[7ma-long-file-${ESC}[0m`);
  });
});

describe("resizeEscape", () => {
  test("keeps the image when its size holds, clearing only below it; otherwise clears it too", () => {
    expect(resizeEscape(G, true)).toBe(`${ESC}[33;1H${ESC}[J`);
    expect(resizeEscape(G, false)).toBe(`${ESC}[2J`);
  });
});
