import { describe, expect, test } from "bun:test";
import { detectFileTransferBytes, HERDR_FILE_TRANSFER_BYTES } from "../geometry.ts";
import { pageScale, resolveFrameGeometry } from "./geometry.ts";

describe("pageScale", () => {
  test("follows the cell's height in half steps, and never shrinks the page below one image px per CSS px", () => {
    const scales = [7, 11, 15, 19, 20, 24, 28, 31, 40].map((cellHpx) => pageScale({ cellWpx: 1, cellHpx }));
    expect(scales).toEqual([1, 1, 1, 1, 1.5, 1.5, 2, 2, 2.5]);
  });
});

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

  test("the same pane on screens of other densities shows about as much of the page", () => {
    const pane = (cellWpx: number, cellHpx: number) => {
      const cell = { cellWpx, cellHpx };
      const g = resolveFrameGeometry({ cols: 104, rows: 33 }, cell, pageScale(cell), null);
      return [g.scale, g.widthPx, g.heightPx, g.widthCss, g.heightCss];
    };
    expect(pane(7, 15)).toEqual([1, 728, 480, 728, 480]);
    expect(pane(12, 24)).toEqual([1.5, 1248, 768, 832, 512]);
    expect(pane(14, 31)).toEqual([2, 1456, 992, 728, 496]);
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
    expect(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 9, cellHpx: 24 }, 1.5, null).cols).toBe(103);
    expect(resolveFrameGeometry({ cols: 104, rows: 40 }, { cellWpx: 7, cellHpx: 24 }, 1.5, null).cols).toBe(102);
    expect(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 7, cellHpx: 24 }, 2.5, null).cols).toBe(100);
  });

  test("the image is always whole cells and whole CSS px, inside the pane and above the status line", () => {
    for (const scale of [1, 1.5, 2, 2.5, 3]) {
      for (const cellWpx of [7, 8, 14, 15]) {
        for (const cellHpx of [16, 27, 31]) {
          for (const screen of [{ cols: 80, rows: 24 }, { cols: 213, rows: 61 }, { cols: 9, rows: 6 }]) {
            const g = resolveFrameGeometry(screen, { cellWpx, cellHpx }, scale, null);
            expect(g.widthPx).toBe(g.cols * cellWpx);
            expect(g.heightPx).toBe(g.rows * cellHpx);
            expect(Number.isInteger(g.widthCss) && Number.isInteger(g.heightCss)).toBe(true);
            expect([g.widthCss * scale, g.heightCss * scale]).toEqual([g.widthPx, g.heightPx]);
            expect(g.cols).toBeLessThanOrEqual(screen.cols);
            expect(g.rows).toBeLessThanOrEqual(screen.rows - 1);
            expect(screen.cols - g.cols).toBeLessThan(2 * scale);
            expect(screen.rows - 1 - g.rows).toBeLessThan(2 * scale);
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
