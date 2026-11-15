import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { HighlightStyle, bracketMatching, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting, type LanguageSupport } from '@codemirror/language';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { xml } from '@codemirror/lang-xml';
import { tags as t } from '@lezer/highlight';
import type { EditorApi, EditorState as DocState } from './TextEditor';

/** The file types shown with colours and fold arrows. Everything else keeps the plain editor. */
const LANGUAGES: Record<string, () => LanguageSupport> = { js: () => javascript(), json: () => json(), css: () => css(), html: () => html(), htm: () => html(), svg: () => xml(), md: () => markdown() };

const colours = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], color: 'var(--syn-kw)' },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'var(--syn-str)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--syn-num)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--syn-com)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName)], color: 'var(--syn-fn)' },
  { tag: [t.tagName, t.heading, t.link], color: 'var(--syn-tag)' },
  { tag: [t.attributeName, t.propertyName, t.className, t.typeName], color: 'var(--syn-attr)' },
  { tag: t.heading, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strong, fontWeight: '700' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--text)', backgroundColor: 'var(--bg)', fontSize: '13px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'ui-monospace, Menlo, Consolas, monospace', lineHeight: '1.55', overflow: 'auto' },
  '.cm-content': { caretColor: 'var(--text)', padding: '12px 0' },
  '.cm-line': { padding: '0 12px' },
  '.cm-cursor': { borderLeftColor: 'var(--text)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'color-mix(in srgb, var(--accent) 30%, transparent)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent) 7%, transparent)' },
  '.cm-gutters': { backgroundColor: 'var(--panel)', color: 'var(--muted)', border: 'none', borderRight: '1px solid var(--line)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text)' },
  '.cm-foldGutter span': { cursor: 'pointer', padding: '0 4px' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--panel2)', border: '1px solid var(--line)', color: 'var(--muted)', padding: '0 6px', borderRadius: '6px' },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--accent) 25%, transparent)' },
});

interface Props {
  value: string;
  ext: string;
  onChange: (text: string) => void;
  onState?: (s: DocState) => void;
  label: string;
  wrap?: boolean;
}

/** A code editor with colours, fold arrows beside the line numbers, and its own undo history. */
export const CodeEditor = forwardRef<EditorApi, Props>(function CodeEditor({ value, ext, onChange, onState, label, wrap = false }, ref) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const wrapSlot = useRef(new Compartment());
  const cb = useRef({ onChange, onState });
  cb.current = { onChange, onState };

  useEffect(() => {
    if (!host.current) return;
    const extensions: Extension[] = [
      lineNumbers(),
      foldGutter(),
      history(),
      drawSelection(),
      highlightActiveLine(),
      indentOnInput(),
      bracketMatching(),
      syntaxHighlighting(colours),
      theme,
      keymap.of([...foldKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
      EditorView.contentAttributes.of({ 'aria-label': label, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
      wrapSlot.current.of(wrap ? EditorView.lineWrapping : []),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) cb.current.onChange(u.state.doc.toString());
        cb.current.onState?.({ canUndo: undoDepth(u.state) > 0, canRedo: redoDepth(u.state) > 0 });
      }),
    ];
    const lang = LANGUAGES[ext]?.();
    if (lang) extensions.push(lang);
    const v = new EditorView({ parent: host.current, state: EditorState.create({ doc: value, extensions }) });
    view.current = v;
    cb.current.onState?.({ canUndo: false, canRedo: false });
    return () => {
      v.destroy();
      view.current = null;
    };
    // The editor is rebuilt (by key) whenever the text is replaced from outside, so it only reads the starting text once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ext, label]);

  useEffect(() => {
    view.current?.dispatch({ effects: wrapSlot.current.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap]);

  useImperativeHandle(ref, () => ({
    undo: () => {
      if (view.current) undo(view.current);
    },
    redo: () => {
      if (view.current) redo(view.current);
    },
    focus: () => view.current?.focus(),
    replaceAll: (text: string) => {
      const v = view.current;
      if (v) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, userEvent: 'input.format' });
    },
  }));

  return <div className="cm-host" ref={host} />;
});
