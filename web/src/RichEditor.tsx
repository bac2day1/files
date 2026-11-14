import { Image } from '@tiptap/extension-image';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Placeholder } from '@tiptap/extensions';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Markdown } from '@tiptap/markdown';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { EditorApi, EditorState } from './TextEditor';

interface Props {
  value: string;
  onChange: (markdown: string) => void;
  onState?: (s: EditorState) => void;
  /** Called once with the editor's own tidy version of the Markdown, so opening a file isn't counted as an edit. */
  onReadyMarkdown?: (markdown: string) => void;
  label: string;
  readOnly?: boolean;
  /** Word mode: value is HTML, and changes are reported as a JSON string of the document instead of Markdown. */
  word?: boolean;
}

const SAFE_URL = /^(https?:|mailto:|\/|\.\/|\.\.\/|#)/i;

function cleanUrl(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (SAFE_URL.test(v)) return v;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return null;
  return `https://${v}`;
}

/** Rich Markdown editing. What you see is the formatted page; saving writes Markdown back. */
const RichEditor = forwardRef<EditorApi, Props>(function RichEditor({ value, onChange, onState, onReadyMarkdown, label, readOnly, word }, ref) {
  const [linkOpen, setLinkOpen] = useState(false);
  const [url, setUrl] = useState('');
  const serialise = (ed: { getMarkdown: () => string; getJSON: () => unknown }) => (word ? JSON.stringify(ed.getJSON()) : ed.getMarkdown());

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ underline: word ? {} : false, link: { openOnClick: false, autolink: false, HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' } } }),
      Markdown,
      Placeholder.configure({ placeholder: 'Start writing…' }),
      Table,
      TableRow,
      TableHeader,
      TableCell,
      TaskList,
      TaskItem.configure({ nested: true }),
      Image.configure({ inline: true, allowBase64: false }),
    ],
    content: value,
    contentType: word ? 'html' : 'markdown',
    editable: !readOnly,
    editorProps: { attributes: { 'aria-label': label, 'aria-multiline': 'true', role: 'textbox', class: 'prose' } },
    // Only real edits count, so opening a file never marks it as changed.
    onUpdate: ({ editor: ed }) => onChange(serialise(ed)),
  });

  const reported = useRef(false);
  useEffect(() => {
    if (!editor || reported.current) return;
    reported.current = true;
    onReadyMarkdown?.(serialise(editor));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, onReadyMarkdown]);

  useEffect(() => {
    if (!editor || !onState) return;
    const report = () => onState({ canUndo: editor.can().undo(), canRedo: editor.can().redo() });
    report();
    editor.on('transaction', report);
    return () => {
      editor.off('transaction', report);
    };
  }, [editor, onState]);

  useImperativeHandle(ref, () => ({
    undo: () => editor?.chain().focus().undo().run(),
    redo: () => editor?.chain().focus().redo().run(),
    focus: () => editor?.commands.focus(),
  }));

  if (!editor) return <div className="muted pad">Loading editor…</div>;

  const btn = (name: string, text: string, active: boolean, run: () => void, title = name) => (
    <button type="button" className={`rt-btn${active ? ' on' : ''}`} aria-pressed={active} aria-label={title} title={title} onMouseDown={(e) => e.preventDefault()} onClick={run}>
      {text}
    </button>
  );

  const applyLink = () => {
    const href = cleanUrl(url);
    const chain = editor.chain().focus().extendMarkRange('link');
    if (href) chain.setLink({ href }).run();
    else chain.unsetLink().run();
    setLinkOpen(false);
  };

  return (
    <div className="rich">
      {!readOnly && (
        <div className="rt-bar" role="toolbar" aria-label="Formatting">
          {btn('Heading 1', 'H1', editor.isActive('heading', { level: 1 }), () => editor.chain().focus().toggleHeading({ level: 1 }).run())}
          {btn('Heading 2', 'H2', editor.isActive('heading', { level: 2 }), () => editor.chain().focus().toggleHeading({ level: 2 }).run())}
          {btn('Heading 3', 'H3', editor.isActive('heading', { level: 3 }), () => editor.chain().focus().toggleHeading({ level: 3 }).run())}
          <span className="rt-sep" />
          {btn('Bold', 'B', editor.isActive('bold'), () => editor.chain().focus().toggleBold().run(), 'Bold (Ctrl+B)')}
          {btn('Italic', 'I', editor.isActive('italic'), () => editor.chain().focus().toggleItalic().run(), 'Italic (Ctrl+I)')}
          {word && btn('Underline', 'U', editor.isActive('underline'), () => editor.chain().focus().toggleUnderline().run(), 'Underline (Ctrl+U)')}
          {btn('Strikethrough', 'S', editor.isActive('strike'), () => editor.chain().focus().toggleStrike().run())}
          {btn('Code', '</>', editor.isActive('code'), () => editor.chain().focus().toggleCode().run(), 'Inline code')}
          <span className="rt-sep" />
          {btn('Bulleted list', '• List', editor.isActive('bulletList'), () => editor.chain().focus().toggleBulletList().run())}
          {btn('Numbered list', '1. List', editor.isActive('orderedList'), () => editor.chain().focus().toggleOrderedList().run())}
          {btn('Quote', '❝', editor.isActive('blockquote'), () => editor.chain().focus().toggleBlockquote().run())}
          {btn('Code block', '{ }', editor.isActive('codeBlock'), () => editor.chain().focus().toggleCodeBlock().run())}
          <span className="rt-sep" />
          {btn(
            'Link',
            'Link',
            editor.isActive('link'),
            () => {
              setUrl((editor.getAttributes('link').href as string | undefined) ?? '');
              setLinkOpen((o) => !o);
            },
            'Add or edit a link',
          )}
        </div>
      )}
      {linkOpen && (
        <form
          className="rt-link"
          onSubmit={(e) => {
            e.preventDefault();
            applyLink();
          }}
        >
          <input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Paste a web address (leave empty to remove the link)" aria-label="Link address" />
          <button type="submit" className="primary">
            Apply
          </button>
          <button type="button" className="ghost" onClick={() => setLinkOpen(false)}>
            Cancel
          </button>
        </form>
      )}
      <EditorContent editor={editor} className="rt-body" />
    </div>
  );
});

export default RichEditor;
