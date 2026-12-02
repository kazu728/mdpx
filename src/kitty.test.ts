import { describe, expect, test } from "bun:test";
import { deleteAll, display } from "./kitty.ts";

const PROTOCOL_CHUNK_LIMIT = 4096;

function commands(escape: string): { keys: Record<string, string>; payload: string }[] {
  return [...escape.matchAll(/\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/g)].map((m) => ({
    keys: Object.fromEntries(m[1]!.split(",").map((kv) => kv.split("="))),
    payload: m[2] ?? "",
  }));
}

describe("display", () => {
  test("splits a PNG into chunks the terminal reassembles into one image, shown without moving the cursor", () => {
    const png = "A".repeat(PROTOCOL_CHUNK_LIMIT * 2) + "B".repeat(10);
    const chunks = commands(display(7, 3, png));
    expect(chunks.map((c) => c.payload).join("")).toBe(png);
    expect(chunks.every((c) => c.payload.length <= PROTOCOL_CHUNK_LIMIT)).toBe(true);
    expect(chunks.map((c) => c.keys)).toStrictEqual([
      { a: "T", f: "100", t: "d", i: "7", p: "3", C: "1", q: "2", m: "1" },
      { m: "1" },
      { m: "0" },
    ]);

    const [single] = commands(display(7, 3, "Zm9v"));
    expect(single!.keys).toMatchObject({ a: "T", i: "7", m: "0" });
  });
});

describe("deleteAll", () => {
  test("frees every image", () => {
    expect(commands(deleteAll())[0]!.keys).toStrictEqual({ a: "d", d: "A" });
  });
});
