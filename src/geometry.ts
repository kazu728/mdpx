export interface CellSize {
  cellHpx: number;
  cellWpx: number;
}

export interface ScreenSize {
  cols: number;
  rows: number;
}

const RGBA_BYTES = 4;
const STATUS_ROWS = 1;
const CSS_PX_PER_CELL_HEIGHT = 16;
const SCALE_STEPS = 2;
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

export function pageScale(cell: CellSize): number {
  return Math.max(1, Math.round((cell.cellHpx / CSS_PX_PER_CELL_HEIGHT) * SCALE_STEPS) / SCALE_STEPS);
}

/** The most cells, up to `cells`, that span a whole number of CSS px; at least one such step. */
function usableCells(cells: number, cellPx: number, scale: number): number {
  const scaleSteps = scale * SCALE_STEPS;
  const step = scaleSteps / gcd(scaleSteps, cellPx * SCALE_STEPS);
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

/** Herdr hands a local terminal an image through a file only up to this size, decoded to RGBA. */
export const HERDR_FILE_TRANSFER_BYTES = 16 * 1024 * 1024;

function insideHerdr(env: NodeJS.ProcessEnv): boolean {
  const v = env.HERDR_ENV;
  return v !== undefined && v !== "" && v !== "0";
}

export function detectFileTransferBytes(env: NodeJS.ProcessEnv = process.env): number | null {
  return insideHerdr(env) ? HERDR_FILE_TRANSFER_BYTES : null;
}
