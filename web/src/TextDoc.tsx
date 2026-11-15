import { Suspense, forwardRef, lazy, useCallback, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { ApiError, api, formatAgo, formatSize } from './api';
import { I } from './Icons';
import { richEditRisk } from './mdSafety';
import { forgetPeeks } from './Peek';
import { extOf } from './fileTypes';
import { canFormat, formatCode, hasCodeView } from './format';
import { TextEditor, type EditorApi, type EditorState } from './TextEditor';

const RichEditor = lazy(() => import('./RichEditor'));
const CodeEditor = lazy(() => import('./CodeEditor').then((m) => ({ default: m.CodeEditor })));

interface Loaded {
  text: string;
  rev: string;
  size: number;
  mtime: number;
}

export interface TextDocApi {
  /** Saves if there is anything to save. Resolves true when nothing is left unsaved. */
  save: () => Promise<boolean>;
}

interface Props {
  path: string;
  name: string;
  isMarkdown: boolean;
  /** A Word document: edited in the formatted editor and saved back as .docx. */
  isWord?: boolean;
  onDirty: (dirty: boolean) => void;
  onSaved: () => void;
  onHistory: () => void;
  /** Shown instead when the file can't be edited here (too big, or not plain text). */
  fallback: ReactNode | ((reason: string) => ReactNode);
}

type Mode = 'rich' | 'source';

export const TextDoc = forwardRef<TextDocApi, Props>(function TextDoc({ path, name, isMarkdown, isWord = false, onDirty, onSaved, onHistory, fallback }, ref) {
  const [doc, setDoc] = useState<Loaded | null>(null);
  const [pictures, setPictures] = useState(0);
  const [unavailable, setUnavailable] = useState('');
  const [loadError, setLoadError] = useState('');
  const [disk, setDisk] = useState('');
  const [draft, setDraft] = useState('');
  const [baseline, setBaseline] = useState('');
  const [mode, setMode] = useState<Mode>('source');
  const [modeNote, setModeNote] = useState('');
  const [editorKey, setEditorKey] = useState(0);
  const [state, setState] = useState<EditorState>({ canUndo: false, canRedo: false });
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [wrap, setWrap] = useState(() => {
    try {
      return localStorage.getItem('editor-wrap') === '1';
    } catch {
      return false;
    }
  });
  const toggleWrap = () =>
    setWrap((w) => {
      try {
        localStorage.setItem('editor-wrap', w ? '0' : '1');
      } catch {
        /* the choice just won't be remembered */
      }
      return !w;
    });
  const rev = useRef('');
  const editor = useRef<EditorApi>(null);
  const ext = extOf(name);
  const [tidying, setTidying] = useState(false);
  const [tidyNote, setTidyNote] = useState('');
  const live = useRef({ draft: '', baseline: '' });
  live.current = { draft, baseline };

  const dirty = doc !== null && draft !== baseline;

  useEffect(() => {
    onDirty(dirty);
  }, [dirty, onDirty]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      let d: Loaded;
      if (isWord) {
        const w = await api<{ html: string; pictures: number; rev: string; size: number; mtime: number }>('GET', `/api/docx?path=${encodeURIComponent(path)}`);
        d = { text: w.html, rev: w.rev, size: w.size, mtime: w.mtime };
        setPictures(w.pictures);
      } else {
        d = await api<Loaded>('GET', `/api/text?path=${encodeURIComponent(path)}`);
      }
      rev.current = d.rev;
      setDoc(d);
      setDisk(d.text);
      setDraft(d.text);
      setBaseline(d.text);
      const risk = isMarkdown ? richEditRisk(d.text) : null;
      setMode(isWord || (isMarkdown && !risk) ? 'rich' : 'source');
      setModeNote(risk ? `Opened as plain Markdown because ${risk}. The formatted editor would rewrite parts of it.` : '');
      setEditorKey((k) => k + 1);
      setConflict(false);
      setError('');
    } catch (err) {
      if (err instanceof ApiError && (err.status === 413 || err.status === 415 || err.status === 422)) setUnavailable(err.message);
      else setLoadError((err as Error).message);
    }
  }, [path, isMarkdown, isWord]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(
    async (force = false): Promise<boolean> => {
      const { draft: text, baseline: base } = live.current;
      if (text === base) return true;
      setSaving(true);
      setError('');
      try {
        const out = isWord
          ? await api<{ rev: string; size: number; mtime: number; changed: boolean }>('PUT', '/api/docx', { path, doc: JSON.parse(text), rev: rev.current, force })
          : await api<{ rev: string; size: number; mtime: number; changed: boolean }>('PUT', '/api/text', { path, text, rev: rev.current, force });
        rev.current = out.rev;
        setDisk(text);
        setBaseline(text);
        setSavedAt(Date.now());
        setConflict(false);
        forgetPeeks();
        onSaved();
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) setConflict(true);
        else setError((err as Error).message);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [path, onSaved, isWord],
  );

  useImperativeHandle(ref, () => ({ save: () => save() }), [save]);

  const revert = () => {
    if (isWord) {
      void load();
      return;
    }
    setDraft(disk);
    setBaseline(disk);
    setEditorKey((k) => k + 1);
    setError('');
  };

  const switchMode = (next: Mode) => {
    if (next === mode) return;
    if (!dirty) {
      setDraft(disk);
      setBaseline(disk);
    }
    setMode(next);
    setEditorKey((k) => k + 1);
  };

  // The formatted editor rewrites Markdown in its own tidy style; that tidy copy is the starting point, so just opening a file never counts as an edit.
  const onRichChange = useCallback((md: string) => setDraft(md), []);
  const onRichReady = useCallback((md: string) => {
    if (live.current.draft === live.current.baseline) {
      setDraft(md);
      setBaseline(md);
    }
  }, []);

  const tidy = async () => {
    setTidying(true);
    setTidyNote('');
    try {
      const out = await formatCode(ext, live.current.draft);
      if (out === live.current.draft) setTidyNote('Already tidy.');
      else editor.current?.replaceAll?.(out);
    } catch (err) {
      setTidyNote((err as Error).message);
    } finally {
      setTidying(false);
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    } else if (e.key === 'Escape') {
      const t = e.target as HTMLElement;
      if (t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement || t.isContentEditable) {
        e.stopPropagation();
        t.blur();
      }
    }
  };

  if (unavailable) {
    return (
      <div className="doc-fallback">
        {!isWord && <div className="note-bar">{unavailable}. Showing a read-only view instead.</div>}
        {typeof fallback === 'function' ? fallback(unavailable) : fallback}
      </div>
    );
  }
  if (loadError) return <div className="error">{loadError}</div>;
  if (!doc) return <div className="muted">Loading…</div>;

  const status = saving ? 'Saving…' : dirty ? 'Unsaved changes' : savedAt ? `Saved ${formatAgo(savedAt)}` : `${formatSize(doc.size)}`;

  return (
    <div className="doc" onKeyDown={onKeyDown}>
      <div className="doc-bar" role="toolbar" aria-label={`Editing ${name}`}>
        <button className="primary icon-text" disabled={!dirty || saving} onClick={() => void save()} title="Save (Ctrl+S)">
          <I.save size={18} /> Save
        </button>
        <button className="ghost icon-text" disabled={!state.canUndo} onClick={() => editor.current?.undo()} title="Undo (Ctrl+Z)">
          <I.undo size={18} /> Undo
        </button>
        <button className="ghost icon-text" disabled={!state.canRedo} onClick={() => editor.current?.redo()} title="Redo (Ctrl+Shift+Z)">
          <I.redo size={18} /> Redo
        </button>
        <button className="ghost icon-text" disabled={!dirty} onClick={revert} title="Throw away everything since the last save">
          Revert
        </button>
        <button className="ghost icon-text" disabled={dirty} onClick={onHistory} title={dirty ? 'Save or revert first so the comparison is accurate' : 'See earlier versions and what changed'}>
          <I.history size={18} /> History
        </button>
        {mode === 'source' && (
          <button className={`ghost icon-text${wrap ? ' on' : ''}`} aria-pressed={wrap} onClick={toggleWrap} title="Wrap long lines to fit the window">
            <I.wrap size={18} /> Wrap
          </button>
        )}
        {mode === 'source' && canFormat(ext) && !isWord && (
          <button className="ghost icon-text" disabled={tidying} onClick={() => void tidy()} title="Tidy the layout: indentation, spacing and line breaks (undoable)">
            <I.tidy size={18} /> {tidying ? 'Tidying…' : 'Tidy up'}
          </button>
        )}
        <span className={`doc-status${dirty ? ' dirty' : ''}`} role="status" aria-live="polite">
          {status}
        </span>
        {isMarkdown && (
          <div className="seg" role="group" aria-label="Editing view">
            <button className={mode === 'rich' ? 'on' : ''} onClick={() => switchMode('rich')}>
              Formatted
            </button>
            <button className={mode === 'source' ? 'on' : ''} onClick={() => switchMode('source')}>
              Markdown
            </button>
          </div>
        )}
      </div>
      {modeNote && mode === 'source' && <div className="note-bar">{modeNote}</div>}
      {tidyNote && <div className="note-bar">{tidyNote}</div>}
      {isWord && (
        <div className="note-bar">
          Simple Word editor: headings, bold, italic, underline, lists, links and tables are kept.
          {pictures > 0 ? ` ${pictures} picture${pictures === 1 ? ' is' : 's are'} not shown and will be dropped when you save.` : ''} Headers, footers and fancy layout are dropped too. The original stays in History.
        </div>
      )}
      {conflict && (
        <div className="note-bar warn" role="alert">
          <span>This file was changed somewhere else after you opened it. Your edits have not been saved.</span>
          <span className="note-actions">
            <button className="ghost small" onClick={() => void load()}>
              Reload (lose my edits)
            </button>
            <button className="primary small" onClick={() => void save(true)}>
              Save mine anyway
            </button>
          </span>
        </div>
      )}
      {error && <div className="error">{error}</div>}
      <div className="doc-body">
        {mode === 'rich' ? (
          <Suspense fallback={<div className="muted pad">Loading editor…</div>}>
            <RichEditor
              key={`rich-${editorKey}`}
              ref={editor}
              value={draft}
              word={isWord}
              label={`Editing ${name}`}
              onChange={onRichChange}
              onState={setState}
              onReadyMarkdown={onRichReady}
            />
          </Suspense>
        ) : hasCodeView(ext) && !isWord ? (
          <Suspense fallback={<div className="muted pad">Loading editor…</div>}>
            <CodeEditor key={`src-${editorKey}`} ref={editor} value={draft} ext={ext} onChange={setDraft} onState={setState} label={`Editing ${name}`} wrap={wrap} />
          </Suspense>
        ) : (
          <TextEditor key={`src-${editorKey}`} ref={editor} value={draft} onChange={setDraft} onState={setState} label={`Editing ${name}`} wrap={wrap} />
        )}
      </div>
    </div>
  );
});
