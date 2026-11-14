export interface Piece {
  text: string;
  hot: boolean;
}

export interface Side {
  n: number;
  text: string;
  pieces?: Piece[];
}

export type DiffRow = { kind: 'same'; left: Side; right: Side } | { kind: 'change'; left: Side; right: Side } | { kind: 'del'; left: Side } | { kind: 'add'; right: Side };

export type DiffItem = DiffRow | { kind: 'skip'; count: number };

type Op = { t: 'eq' | 'del' | 'add'; line: string };

const MAX_EDITS = 1500;

/** Shortest edit script (Myers). Returns null when the files differ too much to be worth diffing line by line. */
function myers(a: string[], b: string[]): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDITS);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;

  for (let d = 0; d <= max && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[k - 1 + off]! < v[k + 1 + off]!) ? v[k + 1 + off]! : v[k - 1 + off]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + off] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    trace.push(v.slice());
  }
  if (found < 0) return null;

  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && prev[k - 1 + off]! < prev[k + 1 + off]!) ? k + 1 : k - 1;
    const prevX = prev[prevK + off]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ t: 'eq', line: a[x - 1]! });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ t: 'add', line: b[y - 1]! });
      y--;
    } else {
      ops.push({ t: 'del', line: a[x - 1]! });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ t: 'eq', line: a[x - 1]! });
    x--;
    y--;
  }
  return ops.reverse();
}

function diffLines(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const head: Op[] = a.slice(0, start).map((line) => ({ t: 'eq', line }));
  const tail: Op[] = a.slice(endA).map((line) => ({ t: 'eq', line }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const mid = myers(midA, midB) ?? [...midA.map((line): Op => ({ t: 'del', line })), ...midB.map((line): Op => ({ t: 'add', line }))];
  return [...head, ...mid, ...tail];
}

/** Marks the part of two similar lines that actually changed. */
function inline(a: string, b: string): [Piece[], Piece[]] {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  const build = (t: string, e: number): Piece[] =>
    [
      { text: t.slice(0, s), hot: false },
      { text: t.slice(s, e), hot: true },
      { text: t.slice(e), hot: false },
    ].filter((p) => p.text.length > 0);
  return [build(a, ea), build(b, eb)];
}

export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Side-by-side rows for "before" versus "after". Runs of removed and added lines are paired up so edits sit next to each other. */
export function sideBySide(before: string, after: string): DiffRow[] {
  const ops = diffLines(splitLines(before), splitLines(after));
  const rows: DiffRow[] = [];
  let l = 0;
  let r = 0;
  for (let i = 0; i < ops.length; ) {
    const op = ops[i]!;
    if (op.t === 'eq') {
      rows.push({ kind: 'same', left: { n: ++l, text: op.line }, right: { n: ++r, text: op.line } });
      i++;
      continue;
    }
    const dels: string[] = [];
    const adds: string[] = [];
    while (i < ops.length && ops[i]!.t !== 'eq') {
      (ops[i]!.t === 'del' ? dels : adds).push(ops[i]!.line);
      i++;
    }
    const pairs = Math.min(dels.length, adds.length);
    for (let p = 0; p < pairs; p++) {
      const [lp, rp] = inline(dels[p]!, adds[p]!);
      rows.push({ kind: 'change', left: { n: ++l, text: dels[p]!, pieces: lp }, right: { n: ++r, text: adds[p]!, pieces: rp } });
    }
    for (let p = pairs; p < dels.length; p++) rows.push({ kind: 'del', left: { n: ++l, text: dels[p]! } });
    for (let p = pairs; p < adds.length; p++) rows.push({ kind: 'add', right: { n: ++r, text: adds[p]! } });
  }
  return rows;
}

/** Folds long unchanged stretches into one "N unchanged lines" marker, keeping a little context around each change. */
export function collapse(rows: DiffRow[], context = 3): DiffItem[] {
  const keep = new Array<boolean>(rows.length).fill(false);
  rows.forEach((row, i) => {
    if (row.kind === 'same') return;
    for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) keep[j] = true;
  });
  const out: DiffItem[] = [];
  let hidden = 0;
  rows.forEach((row, i) => {
    if (keep[i]) {
      if (hidden) out.push({ kind: 'skip', count: hidden });
      hidden = 0;
      out.push(row);
    } else {
      hidden++;
    }
  });
  if (hidden) out.push({ kind: 'skip', count: hidden });
  return out;
}

export function changeCounts(rows: DiffRow[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const r of rows) {
    if (r.kind === 'add' || r.kind === 'change') added++;
    if (r.kind === 'del' || r.kind === 'change') removed++;
  }
  return { added, removed };
}
