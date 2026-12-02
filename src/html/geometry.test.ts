import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { detectFileTransferBytes, HERDR_FILE_TRANSFER_BYTES } from "../geometry.ts";
import { pageScale, resolveFrameGeometry } from "./geometry.ts";

describe("pageScale", () => {
  test("follows the cell's height in half steps, and never shrinks the page below one image px per CSS px", () => {
    const scales = [7, 11, 15, 19, 20, 24, 28, 31, 40].map((cellHpx) => pageScale({ cellWpx: 1, cellHpx }));
    assert.deepEqual(scales, [1, 1, 1, 1, 1.5, 1.5, 2, 2, 2.5]);
  });
});

describe("resolveFrameGeometry", () => {
  test("the pane measured on 2026-12-01: every row but the status line, at twice the page's CSS px", () => {
    assert.deepEqual(resolveFrameGeometry({ cols: 104, rows: 33 }, { cellWpx: 14, cellHpx: 31 }, 2, null), {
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
    assert.deepEqual(pane(7, 15), [1, 728, 480, 728, 480]);
    assert.deepEqual(pane(12, 24), [1.5, 1248, 768, 832, 512]);
    assert.deepEqual(pane(14, 31), [2, 1456, 992, 728, 496]);
  });

  test("a row or column that would split a CSS px is left unused", () => {
    const tall = resolveFrameGeometry({ cols: 104, rows: 34 }, { cellWpx: 14, cellHpx: 31 }, 2, null);
    assert.deepEqual([tall.rows, tall.heightCss], [32, 496]);
    const odd = resolveFrameGeometry({ cols: 101, rows: 40 }, { cellWpx: 7, cellHpx: 16 }, 2, null);
    assert.deepEqual([odd.cols, odd.widthCss, odd.rows], [100, 350, 39]);
  });

  test("only as many cells are dropped as the scale needs", () => {
    assert.equal(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 6, cellHpx: 16 }, 4, null).cols, 102);
    assert.equal(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 9, cellHpx: 16 }, 3, null).cols, 103);
    assert.equal(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 7, cellHpx: 16 }, 3, null).cols, 102);
    assert.equal(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 9, cellHpx: 24 }, 1.5, null).cols, 103);
    assert.equal(resolveFrameGeometry({ cols: 104, rows: 40 }, { cellWpx: 7, cellHpx: 24 }, 1.5, null).cols, 102);
    assert.equal(resolveFrameGeometry({ cols: 103, rows: 40 }, { cellWpx: 7, cellHpx: 24 }, 2.5, null).cols, 100);
  });

  test("the image is always whole cells and whole CSS px, inside the pane and above the status line", () => {
    for (const scale of [1, 1.5, 2, 2.5, 3]) {
      for (const cellWpx of [7, 8, 14, 15]) {
        for (const cellHpx of [16, 27, 31]) {
          for (const screen of [{ cols: 80, rows: 24 }, { cols: 213, rows: 61 }, { cols: 9, rows: 6 }]) {
            const g = resolveFrameGeometry(screen, { cellWpx, cellHpx }, scale, null);
            assert.equal(g.widthPx, g.cols * cellWpx);
            assert.equal(g.heightPx, g.rows * cellHpx);
            assert.equal(Number.isInteger(g.widthCss) && Number.isInteger(g.heightCss), true);
            assert.deepEqual([g.widthCss * scale, g.heightCss * scale], [g.widthPx, g.heightPx]);
            assert.ok(g.cols <= screen.cols);
            assert.ok(g.rows <= screen.rows - 1);
            assert.ok(screen.cols - g.cols < 2 * scale);
            assert.ok(screen.rows - 1 - g.rows < 2 * scale);
          }
        }
      }
    }
  });

  test("inside Herdr a wide pane is narrowed until a decoded frame fits the file transfer", () => {
    const cell = { cellWpx: 14, cellHpx: 31 };
    const g = resolveFrameGeometry({ cols: 400, rows: 80 }, cell, 2, HERDR_FILE_TRANSFER_BYTES);
    assert.deepEqual([g.cols, g.rows], [123, 78]);
    assert.ok(g.widthPx * g.heightPx * 4 <= HERDR_FILE_TRANSFER_BYTES);
    assert.ok((g.widthPx + cell.cellWpx) * g.heightPx * 4 > HERDR_FILE_TRANSFER_BYTES);
    assert.equal(resolveFrameGeometry({ cols: 400, rows: 80 }, cell, 2, null).cols, 400);
  });

  test("a frame of exactly 16MiB still fits", () => {
    const g = resolveFrameGeometry({ cols: 300, rows: 33 }, { cellWpx: 16, cellHpx: 32 }, 2, HERDR_FILE_TRANSFER_BYTES);
    assert.deepEqual([g.widthPx, g.heightPx], [4096, 1024]);
    assert.equal(g.widthPx * g.heightPx * 4, HERDR_FILE_TRANSFER_BYTES);
  });
});

describe("detectFileTransferBytes", () => {
  test("applies only inside Herdr", () => {
    assert.equal(detectFileTransferBytes({ HERDR_ENV: "1" }), HERDR_FILE_TRANSFER_BYTES);
    for (const env of [{}, { HERDR_ENV: "" }, { HERDR_ENV: "0" }]) assert.equal(detectFileTransferBytes(env), null);
  });
});
