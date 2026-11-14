/**
 * The rich editor can only hold what it understands. Anything else in a Markdown file (raw HTML, front matter,
 * footnotes...) would be rewritten on save, so those files open as plain source instead.
 * Returns a plain-language reason, or null when the rich editor is safe.
 */
export function richEditRisk(markdown: string): string | null {
  const text = markdown.replace(/\r\n/g, '\n');
  if (/^---\n[\s\S]*?\n---(\n|$)/.test(text)) return 'it starts with a settings block (--- lines)';
  const prose = text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?\n\1[ \t]*$/gm, '').replace(/`[^`\n]*`/g, '');
  if (/<!--/.test(prose) || /<\/?[a-zA-Z][\w-]*(\s[^>]*)?\/?>/.test(prose)) return 'it contains HTML';
  if (/\[\^[^\]\n]+\]/.test(prose)) return 'it has footnotes';
  if (/^ {0,3}\[[^\]\n]+\]:\s*\S+/m.test(prose)) return 'it uses reference-style links';
  if (/\$\$/.test(prose)) return 'it contains math';
  return null;
}
