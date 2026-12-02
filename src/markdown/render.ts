import markdownItKatex from "@vscode/markdown-it-katex";
import katex from "katex";
import markdownit, { type MarkdownIt, type Token } from "markdown-it";
import { githubAlerts } from "./alerts.ts";
import taskLists from "markdown-it-task-lists";
import { bundledLanguages, createHighlighter, type BundledLanguage, type Highlighter } from "shiki";

const THEMES = { light: "github-light", dark: "github-dark" } as const;

const isLanguage = (name: string): name is BundledLanguage => Object.hasOwn(bundledLanguages, name);

interface Renderer {
  highlighter: Highlighter;
  md: MarkdownIt;
}

let rendererPromise: Promise<Renderer> | null = null;
function getRenderer(): Promise<Renderer> {
  return (rendererPromise ??= createHighlighter({ themes: Object.values(THEMES), langs: [] }).then((highlighter) => ({
    highlighter,
    md: createMarkdown(highlighter),
  })));
}

function fenceLanguage(token: Token): string {
  return token.info.trim().split(/\s+/g)[0]!;
}

/** As GitHub does; a style attribute would go with the file's own. */
function alignCellsByAttribute(md: MarkdownIt): void {
  md.core.ruler.push("align_cells", ({ tokens }) => {
    for (const token of tokens) {
      const align = /^text-align:(\w+)$/.exec(String(token.attrGet("style")));
      if (align) token.attrs = [["align", align[1]!]];
    }
  });
}

function createMarkdown(highlighter: Highlighter): MarkdownIt {
  const md = markdownit({ html: true, linkify: true });
  md.linkify.set({ urlAuth: true });
  md.use(taskLists);
  md.use(githubAlerts);
  md.use(alignCellsByAttribute);
  md.use(markdownItKatex.default, { katex, strict: false });

  const escape = md.utils.escapeHtml;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx]!;
    const lang = fenceLanguage(token);
    if (lang === "mermaid") return `<pre class="mermaid">${escape(token.content)}</pre>\n`;
    if (lang === "math") return md.renderer.rules.math_block!(tokens, idx, options, env, self);
    const toHtml = (l: string) =>
      highlighter.codeToHtml(token.content, { lang: l, themes: THEMES, defaultColor: false, rootStyle: false });
    try {
      return toHtml(lang || "text") + "\n";
    } catch {
      return toHtml("text") + "\n";
    }
  };

  return md;
}

export async function renderMarkdown(markdown: string): Promise<string> {
  const { highlighter, md } = await getRenderer();
  const tokens = md.parse(markdown, {});
  const languages = new Set<BundledLanguage>();
  for (const token of tokens) {
    if (token.type !== "fence") continue;
    const language = fenceLanguage(token);
    if (isLanguage(language)) languages.add(language);
  }
  if (languages.size > 0) await highlighter.loadLanguage(...languages);
  return md.renderer.render(tokens, md.options, {});
}
