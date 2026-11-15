import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';

export interface EditorApi {
  undo: () => void;
  redo: () => void;
  focus: () => void;
  /** Swaps in new text as one undoable step (the code editor only). */
  replaceAll?: (text: string) => void;
}

export interface EditorState {
  canUndo: boolean;
  canRedo: boolean;
}

interface Props {
  value: string;
  onChange: (text: string) => void;
  onState?: (s: EditorState) => void;
  label: string;
  readOnly?: boolean;
  wrap?: boolean;
}

const GROUP_MS = 700;
const MAX_STEPS = 500;

/** Where a change ended, so undo can put the cursor back where the edit happened. */
function changeEnd(from: string, to: string): number {
  let s = 0;
  while (s < from.length && s < to.length && from[s] === to[s]) s++;
  let e = 0;
  while (e < from.length - s && e < to.length - s && from[from.length - 1 - e] === to[to.length - 1 - e]) e++;
  return to.length - e;
}

/**
 * A light plain-text editor: line numbers, Tab to indent, and its own undo/redo so a burst of typing undoes as one step
 * (the browser's built-in undo cannot be trusted once the text is controlled from outside).
 */
export const TextEditor = forwardRef<EditorApi, Props>(function TextEditor({ value, onChange, onState, label, readOnly, wrap = false }, ref) {
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const past = useRef<string[]>([]);
  const future = useRef<string[]>([]);
  const current = useRef(value);
  const lastEdit = useRef(0);
  const caret = useRef<number | null>(null);

  const report = () => onState?.({ canUndo: past.current.length > 0, canRedo: future.current.length > 0 });

  const commit = (next: string, group: boolean) => {
    const now = Date.now();
    if (!(group && past.current.length > 0 && now - lastEdit.current < GROUP_MS)) {
      past.current.push(current.current);
      if (past.current.length > MAX_STEPS) past.current.shift();
    }
    lastEdit.current = now;
    future.current = [];
    current.current = next;
    onChange(next);
    report();
  };

  const undo = () => {
    const prev = past.current.pop();
    if (prev === undefined) return;
    future.current.push(current.current);
    caret.current = changeEnd(current.current, prev);
    current.current = prev;
    lastEdit.current = 0;
    onChange(prev);
    report();
  };

  const redo = () => {
    const next = future.current.pop();
    if (next === undefined) return;
    past.current.push(current.current);
    caret.current = changeEnd(current.current, next);
    current.current = next;
    lastEdit.current = 0;
    onChange(next);
    report();
  };

  useImperativeHandle(ref, () => ({ undo, redo, focus: () => area.current?.focus() }));

  // The text can also change from outside (for example "Revert"); that counts as a step too.
  useEffect(() => {
    if (value !== current.current) {
      past.current.push(current.current);
      future.current = [];
      current.current = value;
    }
    report();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  useLayoutEffect(() => {
    if (caret.current !== null && area.current) {
      area.current.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  });

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z' && !e.shiftKey) {
      e.preventDefault();
      undo();
    } else if (mod && ((k === 'z' && e.shiftKey) || k === 'y')) {
      e.preventDefault();
      redo();
    } else if (e.key === 'Tab' && !mod && !e.altKey && !e.shiftKey && !readOnly) {
      e.preventDefault();
      const el = e.currentTarget;
      const { selectionStart: a, selectionEnd: b } = el;
      caret.current = a + 2;
      commit(`${value.slice(0, a)}  ${value.slice(b)}`, false);
    } else if (e.key === 'Escape') {
      // Escape hands the keyboard back to the page (Tab then moves on instead of indenting).
      e.currentTarget.blur();
    }
  };

  const lines = value.split('\n');
  const numbers = wrap ? null : Array.from({ length: lines.length }, (_, i) => i + 1).join('\n');

  // With wrapping, one numbered line can span several rows. A hidden copy of the text, set the same way as the
  // textarea, tells us how tall each line really is so its number can sit beside the first row.
  const mirror = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [heights, setHeights] = useState<number[]>([]);

  useEffect(() => {
    const el = area.current;
    if (!wrap || !el) return;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    setWidth(el.clientWidth);
    return () => watch.disconnect();
  }, [wrap]);

  useLayoutEffect(() => {
    const m = mirror.current;
    if (!wrap || !m || !width) return;
    m.style.width = `${width}px`;
    m.replaceChildren(
      ...lines.map((text) => {
        const row = document.createElement('div');
        row.textContent = text === '' ? '\u200b' : text;
        return row;
      }),
    );
    setHeights(Array.from(m.children, (c) => (c as HTMLElement).getBoundingClientRect().height));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wrap, width, value]);

  return (
    <div className={`ted${wrap ? ' wrap' : ''}`}>
      <div className="ted-gutter" ref={gutter} aria-hidden="true">
        {wrap ? (
          lines.map((_, i) => (
            <div key={i} style={{ height: heights[i] }}>
              {i + 1}
            </div>
          ))
        ) : (
          <pre>{numbers}</pre>
        )}
      </div>
      {wrap && <div className="ted-mirror" ref={mirror} aria-hidden="true" />}
      <textarea
        ref={area}
        className="ted-area"
        value={value}
        readOnly={readOnly}
        wrap={wrap ? 'soft' : 'off'}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        aria-label={label}
        onKeyDown={onKeyDown}
        onScroll={(e) => {
          if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
        }}
        onChange={(e) => {
          const type = (e.nativeEvent as InputEvent).inputType ?? '';
          commit(e.target.value, type.startsWith('insertText') || type.startsWith('deleteContent'));
        }}
      />
    </div>
  );
});
