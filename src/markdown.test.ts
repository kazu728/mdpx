import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { renderDocument } from "./markdown.ts";
import type { Theme } from "./theme.ts";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "mdpx-md-"));
});
after(() => rm(dir, { recursive: true, force: true }));

const render = (markdown: string, theme: Theme = "light") => renderDocument(markdown, { theme, mdDir: dir });
const keys = async (markdown: string, theme: Theme = "light") => (await render(markdown, theme)).map((b) => b.key);

describe("renderDocument", () => {
  test("splits the document into top-level blocks", async () => {
    const blocks = await render("# Title\n\nSome *text*.\n\n- a\n- b\n\n```ts\nlet x = 1;\n```\n\n| a |\n|---|\n| 1 |\n");
    assert.equal(blocks.length, 5);
    assert.equal(blocks[1]!.html, "<p>Some <em>text</em>.</p>\n");
    assert.ok(blocks[2]!.html.includes("<ul>"));
  });

  test("keys are stable across renders and change only for the edited block", async () => {
    const a = await keys("# T\n\nfirst\n\nsecond\n");
    assert.deepEqual(await keys("# T\n\nfirst\n\nsecond\n"), a);
    const b = await keys("# T\n\nfirst, edited\n\nsecond\n");
    assert.equal(b[0], a[0]);
    assert.notEqual(b[1], a[1]);
    assert.equal(b[2], a[2]);
    assert.equal((await keys("# T\n\nfirst\n\n\n\nsecond\n"))[2], a[2]);
  });

  test("a theme switch changes the keys only of blocks rendered for one theme", async () => {
    const light = await keys("plain\n\n```ts\nlet x = 1;\n```\n");
    const dark = await keys("plain\n\n```ts\nlet x = 1;\n```\n", "dark");
    assert.equal(dark[0], light[0]!);
    assert.notEqual(dark[1], light[1]!);
    const code = (await render("```ts\nlet x = 1;\n```\n", "dark"))[0]!.html;
    assert.ok(code.includes('class="shiki github-dark'));
    assert.ok(!(code.slice(0, code.indexOf(">"))).includes("background-color"));
  });

  test("changing a reference definition re-keys the paragraph that uses it", async () => {
    const a = await keys("see [docs][d]\n\nother\n\n[d]: https://a.example\n");
    const b = await keys("see [docs][d]\n\nother\n\n[d]: https://b.example\n");
    assert.notEqual(b[0], a[0]);
    assert.equal(b[1], a[1]);
  });

  test("raw HTML left open is grouped with the blocks until it closes", async () => {
    const blocks = await render("<details>\n<summary>more</summary>\n\ninside **bold**\n\n</details>\n\nafter\n");
    assert.equal(blocks.length, 2);
    assert.match(blocks[0]!.html, /^<details>[\s\S]*<strong>bold<\/strong>[\s\S]*<\/details>\n$/);
    assert.equal(blocks[1]!.html, "<p>after</p>\n");
  });

  test("overwriting a local image re-keys the block that shows it", async () => {
    const png = join(dir, "pic.png");
    await writeFile(png, "one");
    const md = "![pic](./pic.png)\n\ntext\n";
    const a = await keys(md);
    await writeFile(png, "two!");
    await utimes(png, new Date(), new Date(Date.now() + 5000));
    const b = await keys(md);
    assert.notEqual(b[0], a[0]);
    assert.equal(b[1], a[1]);
  });

  test("an image URL Node cannot turn into a path still renders, as the browser would", async () => {
    for (const src of ["100%.png", "file://otherhost/x.png", "http://[broken"]) {
      const blocks = await render(`<img src="${src}">\n\nafter\n`);
      assert.deepEqual(blocks.map((b) => b.html.trim()), [`<img src="${src}">`, "<p>after</p>"]);
    }
  });

  test("Mermaid fences become escaped diagram sources; math renders with KaTeX", async () => {
    const blocks = await render("```mermaid\ngraph TD; A-->B\n```\n\n$E = mc^2$\n");
    assert.equal(blocks[0]!.html, '<pre class="mermaid">graph TD; A--&gt;B\n</pre>\n');
    assert.match(blocks[1]!.html, /class="katex/);
  });

  test("a math fence is told by its first word, case-sensitively, as GitHub does", async () => {
    const blocks = await render("```math\nx^2\n```\n\n```math extra\nx^2\n```\n\n```MATH\nx^2\n```\n");
    assert.ok(blocks[0]!.html.includes('class="katex-block"'));
    assert.ok(blocks[1]!.html.includes('class="katex-block"'));
    assert.ok(blocks[2]!.html.includes('class="shiki'));
  });

  test("Japanese in math mode writes no warning over the terminal", async () => {
    const warn = mock.method(console, "warn");
    try {
      await render("$x = 日本語$\n");
      assert.equal(warn.mock.callCount(), 0);
    } finally {
      warn.mock.restore();
    }
  });

  test("a GitHub alert is one block with the stylesheet's classes", async () => {
    const blocks = await render("> [!NOTE]\n> x\n");
    assert.equal(blocks.length, 1);
    assert.ok(blocks[0]!.html.includes('<div class="markdown-alert markdown-alert-note">'));
  });

  test("an autolink keeps the credentials in its URL", async () => {
    const blocks = await render("https://user:pass@example.com/\n");
    assert.equal(blocks[0]!.html, '<p><a href="https://user:pass@example.com/">https://user:pass@example.com/</a></p>\n');
  });

  test("meta tags in the body cannot redirect the page", async () => {
    const blocks = await render(
      '<meta http-equiv="refresh" content="0;url=https://example.com">\n\n' +
        '<<meta>meta http-equiv="refresh" content="0;url=https://example.com">\n',
    );
    const html = blocks.map((b) => b.html).join("");
    assert.doesNotMatch(html, /<meta\b/i);
    assert.ok(html.includes('&lt;meta http-equiv="refresh"'));
  });
});
