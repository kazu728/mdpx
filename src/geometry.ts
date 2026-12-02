export interface CellSize {
  cellHpx: number;
  cellWpx: number;
}

export interface ScreenSize {
  cols: number;
  rows: number;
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
