import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";
import { renderMarkdown } from "../../../src/markdown/render.ts";

describe("renderMarkdown", () => {
  test("renders the whole file, raw HTML and reference links included", async () => {
    const html = await renderMarkdown("# Title\n\nSome *text*, see [docs][d].\n\n<details>\n\ninside **bold**\n\n</details>\n\n[d]: https://a.example\n");
    assert.equal(
      html,
      '<h1>Title</h1>\n<p>Some <em>text</em>, see <a href="https://a.example">docs</a>.</p>\n' +
        "<details>\n<p>inside <strong>bold</strong></p>\n</details>\n",
    );
  });

  test("code carries its colors for both themes, and leaves the background to the stylesheet", async () => {
    const html = await renderMarkdown("```ts\nlet x = 1;\n```\n");
    assert.match(html, /<pre class="shiki[^"]*"[^>]*><code>/);
    assert.ok(!html.slice(0, html.indexOf(">")).includes("style"));
    assert.match(html, /--shiki-light:#D73A49;--shiki-dark:#F97583/);
  });

  test("any language Shiki knows is colored, by its name or an alias", async () => {
    for (const lang of ["haskell", "hs", "elixir", "zig", "ts"]) {
      assert.match(await renderMarkdown(`\`\`\`${lang}\nlet x = "y"\n\`\`\`\n`), /--shiki-light/, lang);
    }
  });

  test("a language Shiki does not know is shown without colors", async () => {
    const html = await renderMarkdown("```no-such-language\n<x>\n```\n");
    assert.match(html, /<pre class="shiki/);
    assert.ok(html.includes("&#x3C;x>"));
  });

  test("Mermaid fences become escaped diagram sources; math renders with KaTeX", async () => {
    assert.equal(await renderMarkdown("```mermaid\ngraph TD; A-->B\n```\n"), '<pre class="mermaid">graph TD; A--&gt;B\n</pre>\n');
    assert.match(await renderMarkdown("$E = mc^2$\n"), /class="katex/);
  });

  test("a math fence is told by its first word, case-sensitively, as GitHub does", async () => {
    assert.ok((await renderMarkdown("```math\nx^2\n```\n")).includes('class="katex-block"'));
    assert.ok((await renderMarkdown("```math extra\nx^2\n```\n")).includes('class="katex-block"'));
    assert.ok((await renderMarkdown("```MATH\nx^2\n```\n")).includes('class="shiki'));
  });

  test("Japanese in math mode writes no warning over the terminal", async () => {
    const warn = mock.method(console, "warn");
    try {
      await renderMarkdown("$x = 日本語$\n");
      assert.equal(warn.mock.callCount(), 0);
    } finally {
      warn.mock.restore();
    }
  });

  test("table cells are aligned by attribute, as GitHub does", async () => {
    const html = await renderMarkdown("| a | b | c | d |\n| :-- | :-: | --: | --- |\n| 1 | 2 | 3 | 4 |\n");
    assert.deepEqual(html.match(/<t[hd]\b[^>]*>/g), ["th", "td"].flatMap((cell) => [
      `<${cell} align="left">`,
      `<${cell} align="center">`,
      `<${cell} align="right">`,
      `<${cell}>`,
    ]));
  });

  test("a GitHub alert has the stylesheet's classes", async () => {
    assert.ok((await renderMarkdown("> [!NOTE]\n> x\n")).includes('<div class="markdown-alert markdown-alert-note">'));
  });

  test("an autolink keeps the credentials in its URL", async () => {
    assert.equal(
      await renderMarkdown("https://user:pass@example.com/\n"),
      '<p><a href="https://user:pass@example.com/">https://user:pass@example.com/</a></p>\n',
    );
  });
});
