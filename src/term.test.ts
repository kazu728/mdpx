import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";
import { deleteAll } from "./kitty.ts";
import { sanitizeTerminalBlock, Term, type Input } from "./term.ts";
import { FakeTerminal } from "./test-terminal.ts";

const ESC = "\x1b";

describe("Term", () => {
  afterEach(() => {
    mock.timers.reset();
  });

  const QUIT = "quit";

  function terminal() {
    const fake = new FakeTerminal();
    const term = new Term("\x03q", fake.stdin, fake.stdout);
    term.enableInput();
    const read: (Input | typeof QUIT)[] = [];
    term.onQuit(() => read.push(QUIT));
    term.onInput((input) => read.push(input));
    return { term, read, written: fake.written, input: (bytes: string | Buffer) => fake.type(bytes) };
  }

  const char = (char: string): Input => ({ type: "char", char });
  const sequence = (final: string, params = ""): Input => ({ type: "sequence", params, final });

  describe("key input", () => {
    test("the quit keys quit, and every other key and mouse report is input, as soon as it is read", () => {
      const t = terminal();
      for (const [input, read] of [
        ["q", QUIT],
        ["\x03", QUIT],
        ["t", char("t")],
        [" ", char(" ")],
        ["\x04", char("\x04")],
        [`${ESC}[B`, sequence("B")],
        [`${ESC}OA`, sequence("A")],
        [`${ESC}[<0;1;2M`, sequence("M", "<0;1;2")],
      ] as const) {
        t.input(input);
        assert.deepEqual(t.read.at(-1), read);
      }
      assert.equal(t.read.length, 8);
    });

    test("keys arriving together in one read are all handled in order", () => {
      const t = terminal();
      t.input(`t ${ESC}[A${ESC}OB`);
      assert.deepEqual(t.read, [char("t"), char(" "), sequence("A"), sequence("B")]);
    });

    test("a sequence split across reads is reassembled", () => {
      const t = terminal();
      for (const chunk of [ESC, "[", "B"]) t.input(chunk);
      assert.deepEqual(t.read, [sequence("B")]);
    });

    test("characters are read whole, also when their bytes arrive in separate reads", () => {
      const t = terminal();
      for (const byte of Buffer.from(`é${ESC}[Aあ😀`)) t.input(Buffer.of(byte));
      assert.deepEqual(t.read, [char("é"), sequence("A"), char("あ"), char("😀")]);
    });

    test("a lone ESC does not swallow the next key", () => {
      const t = terminal();
      t.input(`${ESC} `);
      assert.deepEqual(t.read, [char(" ")]);
    });

    test("Ctrl-C inside a malformed CSI still quits", () => {
      const t = terminal();
      t.input(`${ESC}[3\x03`);
      assert.deepEqual(t.read.at(-1), QUIT);
    });

    test("terminal replies and string payloads never fire keys", () => {
      const t = terminal();
      t.input(`${ESC}_Gi=31;quit-gG${ESC}\\${ESC}]0;gG\x07${ESC}[6;31;14t${ESC}[?62;cq`);
      assert.deepEqual(t.read, [QUIT]);
      t.input(`${ESC}Pq${ESC}\\${ESC}[6;31;14tq`);
      assert.deepEqual(t.read, [QUIT, QUIT]);
    });

    test("an unterminated sequence is dropped once it grows too long or goes quiet", () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const long = terminal();
      long.input(`${ESC}_Gstuck`);
      long.input("x".repeat(300));
      long.input("q");
      assert.deepEqual(long.read, [QUIT]);

      const quiet = terminal();
      quiet.input(`${ESC}_Gstuck`);
      quiet.input("q");
      assert.deepEqual(quiet.read, []);
      mock.timers.tick(200);
      quiet.input("q");
      assert.deepEqual(quiet.read, [QUIT]);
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
