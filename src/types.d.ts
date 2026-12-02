declare module "markdown-it-task-lists" {
  import type { MarkdownIt } from "markdown-it";
  export default function taskLists(md: MarkdownIt): void;
}

/** A CommonJS package, whose exports Node hands over as the default import; its own types say otherwise. */
declare module "@vscode/markdown-it-katex" {
  import type katex from "katex";
  import type { MarkdownIt } from "markdown-it";
  const exports: { default(md: MarkdownIt, options: { katex: typeof katex; strict: boolean }): void };
  export default exports;
}
