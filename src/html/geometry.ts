import type { CellSize, ScreenSize } from "../geometry.ts";

const RGBA_BYTES = 4;
const STATUS_ROWS = 1;
const PNG_IHDR_BASE64_CHARS = 32;
const PNG_IHDR_WIDTH_OFFSET = 16;
const PNG_IHDR_HEIGHT_OFFSET = 20;

/**
 * The page is shown as one image spanning `cols` x `rows` cells from the top left. The image is
 * exactly that many cells, since Herdr places images by cell count and the terminal would
 * otherwise rescale it, and it is a whole number of CSS px at `scale`.
 */
export interface FrameGeometry {
  readonly screen: ScreenSize;
  readonly cell: CellSize;
  readonly scale: number;
  readonly cols: number;
  readonly rows: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly widthCss: number;
  readonly heightCss: number;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** The most cells, up to `cells`, that span a whole number of CSS px; at least one such step. */
function usableCells(cells: number, cellPx: number, scale: number): number {
  const step = scale / gcd(scale, cellPx);
  return Math.max(step, cells - (cells % step));
}

export function resolveFrameGeometry(
  screen: ScreenSize,
  cell: CellSize,
  scale: number,
  maxFrameBytes: number | null,
): FrameGeometry {
  const rows = usableCells(screen.rows - STATUS_ROWS, cell.cellHpx, scale);
  const heightPx = rows * cell.cellHpx;
  const fittingCols =
    maxFrameBytes === null
      ? screen.cols
      : Math.min(screen.cols, Math.floor(maxFrameBytes / (RGBA_BYTES * heightPx * cell.cellWpx)));
  const cols = usableCells(fittingCols, cell.cellWpx, scale);
  const widthPx = cols * cell.cellWpx;
  return {
    screen,
    cell,
    scale,
    cols,
    rows,
    widthPx,
    heightPx,
    widthCss: widthPx / scale,
    heightCss: heightPx / scale,
  };
}

export function pngFits(pngBase64: string, geometry: FrameGeometry): boolean {
  const head = Buffer.from(pngBase64.slice(0, PNG_IHDR_BASE64_CHARS), "base64");
  return head.readUInt32BE(PNG_IHDR_WIDTH_OFFSET) === geometry.widthPx && head.readUInt32BE(PNG_IHDR_HEIGHT_OFFSET) === geometry.heightPx;
}

export function sameImage(a: FrameGeometry, b: FrameGeometry): boolean {
  return a.cols === b.cols && a.rows === b.rows && a.widthPx === b.widthPx && a.heightPx === b.heightPx;
}
