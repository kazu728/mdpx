import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";
import { markdownControls } from "./html/markdown.ts";
import { deleteAll } from "./kitty.ts";
import { sanitizeTerminalBlock, Term, type Controls, type Input, type Key } from "./term.ts";
import { FakeTerminal } from "./test-terminal.ts";

const ESC = "\x1b";

describe("Term", () => {
  afterEach(() => {
    mock.timers.reset();
  });

  function terminal(controls: Controls = markdownControls) {
    const fake = new FakeTerminal();
    const term = new Term(controls, fake.stdin, fake.stdout);
    term.enableInput();
    const keys: Key[] = [];
    term.onKey((k) => keys.push(k));
    return { term, keys, written: fake.written, input: (bytes: string | Buffer) => fake.type(bytes) };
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
        assert.deepEqual(t.keys.at(-1), key);
      }
      assert.equal(t.keys.length, BINDINGS.length);
    });

    test("keys arriving together in one read are all handled in order", () => {
      const t = terminal();
      t.input(`t ${ESC}[A${ESC}OB`);
      assert.deepEqual(t.keys, [{ type: "theme" }, halfpage(1), sequence("A"), sequence("B")]);
    });

    test("a sequence split across reads is reassembled", () => {
      const t = terminal();
      for (const chunk of [ESC, "[", "B"]) t.input(chunk);
      assert.deepEqual(t.keys, [sequence("B")]);
    });

    test("characters are read whole, also when their bytes arrive in separate reads", () => {
      const inputs: Input[] = [];
      const t = terminal({
        modes: [],
        keymap: (input) => {
          inputs.push(input);
          return null;
        },
      });
      for (const byte of Buffer.from(`é${ESC}[Aあ😀`)) t.input(Buffer.of(byte));
      assert.deepEqual(inputs, [
        { type: "char", char: "é" },
        { type: "sequence", params: "", final: "A" },
        { type: "char", char: "あ" },
        { type: "char", char: "😀" },
      ]);
    });

    test("a lone ESC does not swallow the next key", () => {
      const t = terminal();
      t.input(`${ESC} `);
      assert.deepEqual(t.keys, [halfpage(1)]);
    });

    test("Ctrl-C inside a malformed CSI still quits", () => {
      const t = terminal();
      t.input(`${ESC}[3\x03`);
      assert.deepEqual(t.keys.at(-1), QUIT);
    });

    test("terminal replies and string payloads never fire keys", () => {
      const t = terminal();
      t.input(`${ESC}_Gi=31;quit-gG${ESC}\\${ESC}]0;gG\x07${ESC}[6;31;14t${ESC}[?62;cq`);
      assert.deepEqual(t.keys, [QUIT]);
      t.input(`${ESC}Pq${ESC}\\${ESC}[6;31;14tq`);
      assert.deepEqual(t.keys, [QUIT, QUIT]);
    });

    test("an unterminated sequence is dropped once it grows too long or goes quiet", () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const long = terminal();
      long.input(`${ESC}_Gstuck`);
      long.input("x".repeat(300));
      long.input("q");
      assert.deepEqual(long.keys, [QUIT]);

      const quiet = terminal();
      quiet.input(`${ESC}_Gstuck`);
      quiet.input("q");
      assert.deepEqual(quiet.keys, []);
      mock.timers.tick(200);
      quiet.input("q");
      assert.deepEqual(quiet.keys, [QUIT]);
    });
  });

  describe("queryCellSize", () => {
    test("accepts only whole-pixel cell sizes", async () => {
      const reply = (seq: string) => {
        const t = terminal();
        const size = t.term.queryCellSize(1000);
        assert.deepEqual(t.written, [`${ESC}[16t`]);
        t.input(seq);
        return size;
      };
      assert.deepEqual(await reply(`${ESC}[6;31;14t`), { cellHpx: 31, cellWpx: 14 });
      assert.equal(await reply(`${ESC}[6;20;0.4t`), null);
      assert.equal(await reply(`${ESC}[6;20.5;10t`), null);
    });
  });

  describe("queryKittyGraphics", () => {
    test("supported only when a graphics reply precedes the Primary DA", async () => {
      const probe = (seq: string | null) => {
        const t = terminal();
        const supported = t.term.queryKittyGraphics(seq === null ? 20 : 1000);
        assert.match(t.written.join(""), /^\x1b_G[^;]*\ba=q\b[^;]*;[^\x1b]*\x1b\\\x1b\[c$/);
        if (seq !== null) t.input(seq);
        return supported;
      };
      assert.equal(await probe(`${ESC}_Gi=31;OK${ESC}\\${ESC}[?62;c`), true);
      assert.equal(await probe(`${ESC}[?62;c`), false);
      assert.equal(await probe(null), false);
    });
  });

  describe("alternate screen", () => {
    test("enters with mouse reports in pixels and a full clear, and restore undoes it", () => {
      const { term, written } = terminal();
      term.restore();
      assert.deepEqual(written, []);
      term.enterAltScreen();
      assert.equal(written.join(""), `${ESC}[?1049h${ESC}[?1003h${ESC}[?1006h${ESC}[?1016h${ESC}[?25l${ESC}[2J`);
      written.length = 0;
      term.restore();
      assert.equal(written.join(""), `${deleteAll()}${ESC}[?25h${ESC}[?1016l${ESC}[?1006l${ESC}[?1003l${ESC}[?1049l`);
    });
  });

  describe("sanitizeTerminalBlock", () => {
    test("keeps newlines and tabs but neutralizes other control characters", () => {
      assert.equal(sanitizeTerminalBlock(`Error: ${ESC}[31mx\n  at f\t(a.ts)\r`), "Error: ?[31mx\n  at f\t(a.ts)?");
      assert.equal(sanitizeTerminalBlock("café❤️.md"), "café❤️.md");
    });
  });
});
