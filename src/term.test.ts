import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { markdownControls } from "./html/markdown.ts";
import { deleteAll } from "./kitty.ts";
import { sanitizeTerminalBlock, Term, type Input, type Key } from "./term.ts";

const ESC = "\x1b";

describe("Term", () => {
  let written: string[];

  beforeEach(() => {
    written = [];
    spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    Object.defineProperty(process.stdin, "setRawMode", { value: () => process.stdin, configurable: true });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    Reflect.deleteProperty(process.stdin, "setRawMode");
  });

  function terminal(): { term: Term; keys: Key[]; input(s: string): void } {
    const term = new Term(markdownControls);
    const keys: Key[] = [];
    term.onKey((k) => keys.push(k));
    const feed = (term as unknown as { feed(b: Buffer): void }).feed.bind(term);
    return { term, keys, input: (s) => feed(Buffer.from(s, "latin1")) };
  }

  const sequence = (final: string): Key => ({ type: "input", input: { type: "sequence", params: "", final } });
  const halfpage = (dir: 1 | -1): Key => ({ type: "scroll", delta: { kind: "halfpage", dir } });
  const QUIT: Key = { type: "quit" };

  const BINDINGS: [string, Key][] = [
    ["q", QUIT],
    ["\x03", QUIT],
    ["t", { type: "theme" }],
    [`${ESC}[B`, sequence("B")],
    [`${ESC}[A`, sequence("A")],
    [`${ESC}OB`, sequence("B")],
    [`${ESC}OA`, sequence("A")],
    ["a", { type: "input", input: { type: "char", char: "a" } }],
    [`${ESC}[<0;1;2M`, { type: "input", input: { type: "sequence", params: "<0;1;2", final: "M" } }],
    [" ", halfpage(1)],
    ["\x04", halfpage(1)],
    ["\x15", halfpage(-1)],
    ["g", { type: "scroll", delta: { kind: "top" } }],
    ["G", { type: "scroll", delta: { kind: "bottom" } }],
  ];

  describe("key input", () => {
    test("each key acts as soon as it is read", () => {
      const t = terminal();
      for (const [input, key] of BINDINGS) {
        t.input(input);
        expect(t.keys.at(-1)).toEqual(key);
      }
      expect(t.keys).toHaveLength(BINDINGS.length);
    });

    test("keys arriving together in one read are all handled in order", () => {
      const t = terminal();
      t.input(`t ${ESC}[A${ESC}OB`);
      expect(t.keys).toEqual([{ type: "theme" }, halfpage(1), sequence("A"), sequence("B")]);
    });

    test("a sequence split across reads is reassembled", () => {
      const t = terminal();
      for (const chunk of [ESC, "[", "B"]) t.input(chunk);
      expect(t.keys).toEqual([sequence("B")]);
    });

    test("characters are read whole, also when their bytes arrive in separate reads", () => {
      const inputs: Input[] = [];
      const term = new Term({
        modes: [],
        keymap: (input) => {
          inputs.push(input);
          return null;
        },
      });
      const feed = (term as unknown as { feed(b: Buffer): void }).feed.bind(term);
      for (const byte of Buffer.from(`é${ESC}[Aあ😀`)) feed(Buffer.of(byte));
      expect(inputs).toEqual([
        { type: "char", char: "é" },
        { type: "sequence", params: "", final: "A" },
        { type: "char", char: "あ" },
        { type: "char", char: "😀" },
      ]);
    });

    test("a lone ESC does not swallow the next key", () => {
      const t = terminal();
      t.input(`${ESC} `);
      expect(t.keys).toEqual([halfpage(1)]);
    });

    test("Ctrl-C inside a malformed CSI still quits", () => {
      const t = terminal();
      t.input(`${ESC}[3\x03`);
      expect(t.keys.at(-1)).toEqual(QUIT);
    });

    test("terminal replies and string payloads never fire keys", () => {
      const t = terminal();
      t.input(`${ESC}_Gi=31;quit-gG${ESC}\\${ESC}]0;gG\x07${ESC}[6;31;14t${ESC}[?62;cq`);
      expect(t.keys).toEqual([QUIT]);
      t.input(`${ESC}Pq${ESC}\\${ESC}[6;31;14tq`);
      expect(t.keys).toEqual([QUIT, QUIT]);
    });

    test("an unterminated sequence is dropped once it grows too long or goes quiet", () => {
      jest.useFakeTimers();
      const long = terminal();
      long.input(`${ESC}_Gstuck`);
      long.input("x".repeat(300));
      long.input("q");
      expect(long.keys).toEqual([QUIT]);

      const quiet = terminal();
      quiet.input(`${ESC}_Gstuck`);
      quiet.input("q");
      expect(quiet.keys).toEqual([]);
      jest.advanceTimersByTime(200);
      quiet.input("q");
      expect(quiet.keys).toEqual([QUIT]);
    });
  });

  describe("queryCellSize", () => {
    test("accepts only whole-pixel cell sizes", async () => {
      const reply = (seq: string) => {
        const t = terminal();
        const size = t.term.queryCellSize(1000);
        t.input(seq);
        return size;
      };
      expect(await reply(`${ESC}[6;31;14t`)).toEqual({ cellHpx: 31, cellWpx: 14 });
      expect(written.at(-1)).toBe(`${ESC}[16t`);
      expect(await reply(`${ESC}[6;20;0.4t`)).toBeNull();
      expect(await reply(`${ESC}[6;20.5;10t`)).toBeNull();
    });
  });

  describe("queryKittyGraphics", () => {
    test("supported only when a graphics reply precedes the Primary DA", async () => {
      const probe = (seq: string | null) => {
        const t = terminal();
        const supported = t.term.queryKittyGraphics(seq === null ? 20 : 1000);
        if (seq !== null) t.input(seq);
        return supported;
      };
      expect(await probe(`${ESC}_Gi=31;OK${ESC}\\${ESC}[?62;c`)).toBe(true);
      expect(written.at(-1)).toMatch(/^\x1b_G[^;]*\ba=q\b[^;]*;[^\x1b]*\x1b\\\x1b\[c$/);
      expect(await probe(`${ESC}[?62;c`)).toBe(false);
      expect(await probe(null)).toBe(false);
    });
  });

  describe("alternate screen", () => {
    test("enters with mouse reports in pixels and a full clear, and restore undoes it", () => {
      const term = new Term(markdownControls);
      term.restore();
      expect(written).toEqual([]);
      term.enterAltScreen();
      expect(written.join("")).toBe(`${ESC}[?1049h${ESC}[?1003h${ESC}[?1006h${ESC}[?1016h${ESC}[?25l${ESC}[2J`);
      written.length = 0;
      term.restore();
      expect(written.join("")).toBe(`${deleteAll()}${ESC}[?25h${ESC}[?1016l${ESC}[?1006l${ESC}[?1003l${ESC}[?1049l`);
    });
  });

  describe("sanitizeTerminalBlock", () => {
    test("keeps newlines and tabs but neutralizes other control characters", () => {
      expect(sanitizeTerminalBlock(`Error: ${ESC}[31mx\n  at f\t(a.ts)\r`)).toBe("Error: ?[31mx\n  at f\t(a.ts)?");
      expect(sanitizeTerminalBlock("café❤️.md")).toBe("café❤️.md");
    });
  });
});
