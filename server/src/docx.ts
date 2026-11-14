import mammoth from 'mammoth';
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type ParagraphChild,
} from 'docx';

/** The editor's document shape (TipTap/ProseMirror JSON). Only what the simple Word editor can produce. */
export interface DocNode {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];
const MAX_NODES = 200_000;
const MONO = 'Consolas';

export interface WordPage {
  html: string;
  /** Pictures that the simple editor cannot keep. */
  pictures: number;
  warnings: number;
}

/** Turns a Word file into simple HTML for the editor. Pictures are left out (counted so the editor can say so). */
export async function docxToHtml(buffer: Buffer): Promise<WordPage> {
  let pictures = 0;
  const result = await mammoth.convertToHtml(
    { buffer },
    {
      styleMap: ['u => u', 'strike => s'],
      convertImage: mammoth.images.imgElement(async () => {
        pictures++;
        return { src: '' };
      }),
    },
  );
  const html = result.value.replace(/<img\b[^>]*>/gi, '');
  return { html, pictures, warnings: result.messages.length };
}

/** Plain words from a Word file, for search. */
export async function docxText(buffer: Buffer): Promise<string> {
  return (await mammoth.extractRawText({ buffer })).value;
}

interface Ctx {
  list?: { bullet: boolean; ref: string; level: number; task?: boolean };
  quote?: boolean;
  bold?: boolean;
}

/** Builds a Word file from the editor's document. */
export async function docToDocx(doc: DocNode): Promise<Buffer> {
  let seen = 0;
  const numbering: { reference: string; levels: object[] }[] = [];

  const newNumbering = () => {
    const reference = `n${numbering.length}`;
    numbering.push({
      reference,
      levels: Array.from({ length: 9 }, (_, level) => ({
        level,
        format: LevelFormat.DECIMAL,
        text: `%${level + 1}.`,
        alignment: AlignmentType.START,
        style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
      })),
    });
    return reference;
  };

  const runs = (nodes: DocNode[] | undefined, ctx: Ctx): ParagraphChild[] => {
    const out: ParagraphChild[] = [];
    for (const n of nodes ?? []) {
      if (++seen > MAX_NODES) throw new Error('This document is too large to save here');
      if (n.type === 'hardBreak') {
        out.push(new TextRun({ break: 1 }));
        continue;
      }
      if (typeof n.text !== 'string') continue;
      const marks = new Set((n.marks ?? []).map((m) => m.type));
      const run = new TextRun({
        text: n.text,
        bold: marks.has('bold') || ctx.bold || undefined,
        italics: marks.has('italic') || ctx.quote || undefined,
        underline: marks.has('underline') ? {} : undefined,
        strike: marks.has('strike') || undefined,
        ...(marks.has('code') ? { font: MONO } : {}),
      });
      const link = (n.marks ?? []).find((m) => m.type === 'link');
      const href = typeof link?.attrs?.href === 'string' ? link.attrs.href : '';
      out.push(/^(https?:|mailto:)/i.test(href) ? new ExternalHyperlink({ link: href, children: [run] }) : run);
    }
    return out;
  };

  const paragraph = (node: DocNode, ctx: Ctx, extra: { heading?: (typeof HEADINGS)[number]; prefix?: string; first?: boolean } = {}) => {
    const children = runs(node.content, ctx);
    if (extra.prefix) children.unshift(new TextRun({ text: extra.prefix }));
    const list = ctx.list;
    return new Paragraph({
      children,
      ...(extra.heading ? { heading: extra.heading } : {}),
      ...(list && extra.first !== false
        ? list.bullet
          ? { bullet: { level: Math.min(list.level, 8) } }
          : { numbering: { reference: list.ref, level: Math.min(list.level, 8) } }
        : list
          ? { indent: { left: 720 * (list.level + 1) } }
          : {}),
      ...(ctx.quote ? { indent: { left: 720 }, border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'BBBBBB', space: 8 } } } : {}),
    });
  };

  const blocks = (nodes: DocNode[] | undefined, ctx: Ctx): (Paragraph | Table)[] => {
    const out: (Paragraph | Table)[] = [];
    for (const n of nodes ?? []) {
      if (++seen > MAX_NODES) throw new Error('This document is too large to save here');
      switch (n.type) {
        case 'paragraph':
          out.push(paragraph(n, ctx));
          break;
        case 'heading': {
          const level = Math.min(6, Math.max(1, Number(n.attrs?.level) || 1));
          out.push(paragraph(n, ctx, { heading: HEADINGS[level - 1]! }));
          break;
        }
        case 'bulletList':
        case 'orderedList':
        case 'taskList': {
          const bullet = n.type !== 'orderedList';
          const ref = bullet ? '' : newNumbering();
          const level = ctx.list ? ctx.list.level + 1 : 0;
          for (const item of n.content ?? []) {
            const task = n.type === 'taskList';
            const checked = task && item.attrs?.checked === true;
            const inner = { ...ctx, list: { bullet: bullet && !task, ref, level, task } };
            let first = true;
            for (const part of item.content ?? []) {
              if (part.type === 'paragraph') {
                out.push(paragraph(part, inner, { first, ...(first && task ? { prefix: checked ? '☑ ' : '☐ ' } : {}) }));
                first = false;
              } else {
                out.push(...blocks([part], inner));
              }
            }
          }
          break;
        }
        case 'blockquote':
          out.push(...blocks(n.content, { ...ctx, quote: true }));
          break;
        case 'codeBlock': {
          const code = (n.content ?? []).map((c) => c.text ?? '').join('');
          for (const line of code.split('\n')) {
            out.push(new Paragraph({ children: [new TextRun({ text: line, font: MONO, size: 20 })], shading: { fill: 'F3F4F6' } }));
          }
          break;
        }
        case 'horizontalRule':
          out.push(new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: '999999', space: 1 } } }));
          break;
        case 'table': {
          const rows = (n.content ?? []).map(
            (row) =>
              new TableRow({
                children: (row.content ?? []).map((cell) => {
                  const inner = blocks(cell.content, { ...ctx, bold: cell.type === 'tableHeader' });
                  return new TableCell({ children: inner.length ? inner : [new Paragraph({})] });
                }),
              }),
          );
          if (rows.length) out.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }), new Paragraph({}));
          break;
        }
        default:
          if (n.content) out.push(...blocks(n.content, ctx));
      }
    }
    return out;
  };

  const body = blocks(doc.content, {});
  const document = new Document({
    numbering: { config: numbering as never },
    sections: [{ children: body.length ? body : [new Paragraph({})] }],
  });
  return Packer.toBuffer(document);
}
