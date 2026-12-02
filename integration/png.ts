import { inflateSync } from "node:zlib";

const SIGNATURE_BYTES = 8;
const CHUNK_OVERHEAD_BYTES = 12;

export interface Image {
  width: number;
  height: number;
  /** How many pixels are within `tolerance` of a color on each channel. */
  count(color: readonly [number, number, number], tolerance?: number): number;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Reads the PNGs Chrome makes: 8 bits a channel, RGB or RGBA, not interlaced. */
export function decodePng(png: Buffer): Image {
  const data: Buffer[] = [];
  for (let at = SIGNATURE_BYTES; at < png.length; at += png.readUInt32BE(at) + CHUNK_OVERHEAD_BYTES) {
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  const channels = png[25] === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(data));
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const left = x >= channels ? pixels[at - channels]! : 0;
      const up = y > 0 ? pixels[at - stride]! : 0;
      const corner = x >= channels && y > 0 ? pixels[at - stride - channels]! : 0;
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, corner)][filter]!;
      pixels[at] = raw[y * (stride + 1) + 1 + x]! + predicted;
    }
  }
  return {
    width,
    height,
    count(color, tolerance = 2) {
      let n = 0;
      for (let at = 0; at < pixels.length; at += channels) {
        if (color.every((v, i) => Math.abs(pixels[at + i]! - v) <= tolerance)) n++;
      }
      return n;
    },
  };
}
