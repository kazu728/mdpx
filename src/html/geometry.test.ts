import { describe, expect, test } from "bun:test";
import { detectFileTransferBytes, HERDR_FILE_TRANSFER_BYTES } from "../geometry.ts";
import { resolveFrameGeometry } from "./geometry.ts";

describe("resolveFrameGeometry", () => {
  test("the pane measured on 2026-12-01: every row but the status line, at twice the page's CSS px", () => {
    expect(resolveFrameGeometry({ cols: 104, rows: 33 }, { cellWpx: 14, cellHpx: 31 }, 2, null)).toEqual({
      screen: { cols: 104, rows: 33 },
      cell: { cellWpx: 14, cellHpx: 31 },
      scale: 2,
      cols: 104,
      rows: 32,
      widthPx: 1456,
      heightPx: 992,
      widthCss: 728,
      heightCss: 496,
    });
  });

  test("a row or column that would split a CSS px is left unused", () => {
    const tall = resolveFrameGeometry({ cols: 104, rows: 34 }, { cellWpx: 14, cellHpx: 31 }, 2, null);
    expect([tall.rows, tall.heightCss]).toEqual([32, 496]);
    const odd = resolveFrameGeometry({ cols: 101, rows: 40 }, { cellWpx: 7, cellHpx: 16 }, 2, null);
    expect([odd.cols, odd.widthCss, odd.rows]).toEqual([100, 350, 39]);
  });

  test("only as many cells are dropped as the scale needs", () => {
    expect(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 6, cellHpx: 16 }, 4, null).cols).toBe(102);
    expect(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 9, cellHpx: 16 }, 3, null).cols).toBe(103);
    expect(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 7, cellHpx: 16 }, 3, null).cols).toBe(102);
  });

  test("the image is always whole cells and whole CSS px, inside the pane and above the status line", () => {
    for (const scale of [1, 2, 3]) {
      for (const cellWpx of [7, 8, 14, 15]) {
        for (const cellHpx of [16, 27, 31]) {
          for (const screen of [{ cols: 80, rows: 24 }, { cols: 213, rows: 61 }, { cols: 9, rows: 4 }]) {
            const g = resolveFrameGeometry(screen, { cellWpx, cellHpx }, scale, null);
            expect(g.widthPx).toBe(g.cols * cellWpx);
            expect(g.heightPx).toBe(g.rows * cellHpx);
            expect(Number.isInteger(g.widthCss) && Number.isInteger(g.heightCss)).toBe(true);
            expect([g.widthCss * scale, g.heightCss * scale]).toEqual([g.widthPx, g.heightPx]);
            expect(g.cols).toBeLessThanOrEqual(screen.cols);
            expect(g.rows).toBeLessThanOrEqual(screen.rows - 1);
            expect(screen.cols - g.cols).toBeLessThan(scale);
            expect(screen.rows - 1 - g.rows).toBeLessThan(scale);
          }
        }
      }
    }
  });

  test("inside Herdr a wide pane is narrowed until a decoded frame fits the file transfer", () => {
    const cell = { cellWpx: 14, cellHpx: 31 };
    const g = resolveFrameGeometry({ cols: 400, rows: 80 }, cell, 2, HERDR_FILE_TRANSFER_BYTES);
    expect([g.cols, g.rows]).toEqual([123, 78]);
    expect(g.widthPx * g.heightPx * 4).toBeLessThanOrEqual(HERDR_FILE_TRANSFER_BYTES);
    expect((g.widthPx + cell.cellWpx) * g.heightPx * 4).toBeGreaterThan(HERDR_FILE_TRANSFER_BYTES);
    expect(resolveFrameGeometry({ cols: 400, rows: 80 }, cell, 2, null).cols).toBe(400);
  });

  test("a frame of exactly 16MiB still fits", () => {
    const g = resolveFrameGeometry({ cols: 300, rows: 33 }, { cellWpx: 16, cellHpx: 32 }, 2, HERDR_FILE_TRANSFER_BYTES);
    expect([g.widthPx, g.heightPx]).toEqual([4096, 1024]);
    expect(g.widthPx * g.heightPx * 4).toBe(HERDR_FILE_TRANSFER_BYTES);
  });
});

describe("detectFileTransferBytes", () => {
  test("applies only inside Herdr", () => {
    expect(detectFileTransferBytes({ HERDR_ENV: "1" })).toBe(HERDR_FILE_TRANSFER_BYTES);
    for (const env of [{}, { HERDR_ENV: "" }, { HERDR_ENV: "0" }]) expect(detectFileTransferBytes(env)).toBeNull();
  });
});
