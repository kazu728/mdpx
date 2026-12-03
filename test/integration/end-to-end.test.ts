import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, before, describe, test } from "node:test";
import { resolveExecutable } from "../../src/chrome.ts";
import { decodePng } from "../support/png.ts";

const exe = await resolveExecutable();

/** The CLI under test: the one in src, or a built one named by PAGECAT_ENTRY. */
const ENTRY = process.env.PAGECAT_ENTRY ?? join(import.meta.dirname, "../../src/main.ts");
const TTY = pathToFileURL(join(import.meta.dirname, "../support/tty.ts")).href;

const ESC = "\x1b";
const CELL_SIZE_QUERY = `${ESC}[16t`;
const GRAPHICS_QUERY = /\x1b_G[^;\x1b]*\ba=q\b[^\x1b]*\x1b\\/;
const FRAME = /\x1b_Ga=T[^;]*;[^\x1b]*\x1b\\(?:\x1b_Gm=[01];[^\x1b]*\x1b\\)*/g;
const CHUNK = /\x1b_G([^;]*);([^\x1b]*)\x1b\\/g;
const STATUS = /\x1b\[7m([^\x1b]*)\x1b\[0m/g;
const ALT_ENTER = `${ESC}[?1049h`;
const ALT_EXIT = `${ESC}[?1049l`;

interface PaneOptions {
  cols?: number;
  rows?: number;
  cell?: [width: number, height: number];
  graphics?: boolean;
}

/** pagecat in a process of its own, with this at the other end of its terminal. */
class Pane {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<number | null>;
  output = "";
  errors = "";

  constructor(path: string, { cols = 104, rows = 33, cell = [14, 31], graphics = true }: PaneOptions = {}) {
    const env: NodeJS.ProcessEnv = { ...process.env, PAGECAT_TTY: `${cols}x${rows}` };
    delete env.HERDR_ENV;
    this.child = spawn(process.execPath, ["--import", TTY, ENTRY, path], { env });
    this.exited = new Promise((resolve) => this.child.once("close", resolve));
    this.child.stderr.on("data", (data) => (this.errors += data));
    const asked = new Set<string>();
    const answer = (query: string, seen: boolean, reply: string) => {
      if (!seen || asked.has(query)) return;
      asked.add(query);
      this.child.stdin.write(reply);
    };
    this.child.stdout.setEncoding("latin1").on("data", (data: string) => {
      this.output += data;
      answer("cell", this.output.includes(CELL_SIZE_QUERY), `${ESC}[6;${cell[1]};${cell[0]}t`);
      answer("graphics", GRAPHICS_QUERY.test(this.output), `${graphics ? `${ESC}_Gi=31;OK${ESC}\\` : ""}${ESC}[?62;c`);
    });
  }

  type(bytes: string): void {
    this.child.stdin.write(bytes);
  }

  frames(): Buffer[] {
    return Array.from(this.output.matchAll(FRAME), ([chunks]) =>
      Buffer.from(Array.from(chunks.matchAll(CHUNK), (m) => m[2]).join(""), "base64"),
    );
  }

  status(): string {
    return Array.from(this.output.matchAll(STATUS), (m) => m[1]!).at(-1) ?? "";
  }

  chromePids(): number[] {
    return execFileSync("pgrep", ["-P", String(this.child.pid)], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  }

  async until(check: () => boolean, what: string, timeoutMs = 15000): Promise<void> {
    const end = performance.now() + timeoutMs;
    while (!check()) {
      assert.ok(performance.now() < end, `timed out waiting for ${what}; stderr: ${this.errors}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  showing(color: readonly [number, number, number], pixels: number): Promise<void> {
    return this.until(() => this.frames().length > 0 && decodePng(this.frames().at(-1)!).count(color) >= pixels, `${pixels}px of rgb(${color})`);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const page = (color: readonly number[]) => `<!doctype html><body style="margin: 0; background: rgb(${color})"></body>`;

describe("pagecat", { skip: !exe && "no Chrome" }, () => {
  let dir: string;
  let pane: Pane | null = null;

  before(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "pagecat-end-to-end-")));
  });

  afterEach(() => {
    if (pane?.child.exitCode === null) pane.child.kill("SIGKILL");
    pane = null;
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function open(name: string, content: string, options?: PaneOptions): { pane: Pane; path: string } {
    const path = join(dir, name);
    writeFileSync(path, content);
    return { pane: (pane = new Pane(path, options)), path };
  }

  async function quits(pane: Pane, key: string): Promise<void> {
    const chrome = pane.chromePids();
    assert.ok(chrome.length > 0);
    pane.type(key);
    assert.equal(await pane.exited, 0);
    assert.ok(pane.output.lastIndexOf(ALT_EXIT) > pane.output.lastIndexOf(ALT_ENTER));
    assert.equal(pane.errors, "");
    assert.deepEqual(chrome.filter(alive), []);
  }

  const RED = [207, 34, 46] as const;
  const BLUE = [47, 129, 247] as const;

  test("an HTML file is drawn over the pane, drawn again when it is saved, and Ctrl-C leaves nothing running", async () => {
    const { pane, path } = open("page.html", page(RED));
    await pane.showing(RED, 1456 * 992);
    const { width, height } = decodePng(pane.frames().at(-1)!);
    assert.deepEqual([width, height], [1456, 992]);
    assert.match(pane.status(), /^page\.html /);
    writeFileSync(path, page(BLUE));
    await pane.showing(BLUE, 1456 * 992);
    await quits(pane, "\x03");
  });

  const MARKER = [9, 105, 218] as const;
  const DIAGRAM_NODE = [236, 236, 255] as const;
  const KEYWORD = [215, 58, 73] as const;

  test("a Markdown file is drawn with GitHub's style, its code colored and its diagram drawn, and again when it is saved", async () => {
    const document = (diagram: string) =>
      `> [!NOTE]\n> $x^2$\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\n\`\`\`mermaid\ngraph LR; A-->${diagram}\n\`\`\`\n`;
    const { pane, path } = open("doc.md", document("B"), { rows: 45 });
    await pane.showing(DIAGRAM_NODE, 4000);
    const shown = decodePng(pane.frames().at(-1)!);
    assert.ok(shown.count(MARKER) > 500);
    assert.ok(shown.count(KEYWORD) > 20);
    assert.match(pane.status(), /^doc\.md /);
    writeFileSync(path, "saved\n");
    await pane.until(() => decodePng(pane.frames().at(-1)!).count(DIAGRAM_NODE) === 0, "the saved file");
    await quits(pane, "q");
  });

  test("the page is drawn at the density of the terminal's cells", async () => {
    for (const [cell, size] of [
      [[7, 15], [728, 480]],
      [[12, 24], [1248, 768]],
    ] as const) {
      const { pane } = open("dense.html", page(BLUE), { cell: [...cell] });
      await pane.showing(BLUE, size[0] * size[1]);
      const { width, height } = decodePng(pane.frames().at(-1)!);
      assert.deepEqual([width, height], size);
      await quits(pane, "\x03");
    }
  });

  test("a terminal without kitty graphics is told so, and left as it was", async () => {
    const { pane } = open("page.html", page(RED), { graphics: false });
    assert.equal(await pane.exited, 1);
    assert.match(pane.errors, /kitty graphics/);
    assert.ok(!pane.output.includes(ALT_ENTER));
  });
});
