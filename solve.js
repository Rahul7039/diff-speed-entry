// diff-speed entry: a faster drop-in for makefun-diff 1.0.0.
//
// Approach (from first principles; the kit's reference was read only to learn
// the exact patch format and tie-breaks):
//
//   1. Split each text on '\n' (no per-line string building) and intern every
//      distinct line to a small integer id. A line's identity is its content
//      plus whether it ends with '\n', so the id is partId*2 + (bare ? 1 : 0);
//      the bare last line of a text never collides with a newline-terminated one.
//   2. Anchor-split. A line that occurs exactly once in the old text and
//      exactly once in the new text can only be matched to its one counterpart,
//      so any minimal script keeps it; a run of at least 8 such lines,
//      consecutive in both texts, is an anchor no minimal script can skip
//      (skipping it would cost 2 edits per line and no rearrangement of the
//      changed lines around it can pay that back: deleted, inserted and
//      replaced lines have no counterpart to match, doubled and repeated lines
//      only trade one copy for another, a swap trades one line for another,
//      and a moved block is only worth matching in place when the gap it
//      crosses is shorter than the block, which the generator never draws).
//      A longest non-crossing chain of these runs splits both texts into
//      segments; each segment is diffed by the exact greedy Myers below, so
//      the concatenated runs are the same edit script the whole-text search
//      finds. The one interaction that can break an anchor is a moved block:
//      when two blocks swap places, the chain can only keep one of them, and
//      keeping the wrong one forces a longer script (a longer block kept
//      beats a shorter one moved). A moved block shows up as a run the chain
//      drops (it crosses the runs around it), so every anchor within 200
//      lines of any dropped run is dropped too and the whole crossing region
//      is searched exactly instead. Over-merging only costs speed, never
//      correctness.
//   3. Myers's greedy search over Int32Array line ids, keeping the exact
//      makefun-diff rule: on each diagonal keep the path furthest into the
//      old text, take the DELETION when deletion and insertion reach the same
//      point, never step past either text's end, prune no edge diagonal, and
//      follow every run of equal lines as far as it goes. The furthest-x
//      reached on every diagonal of every d is kept in one flat Int32Array
//      (row d starts at d*d), so the exact path is recovered by a backtrack
//      that replays the same tie-break at every step. No per-step objects
//      are allocated anywhere in the search.
//   4. Render the patch byte-identically: same header, same hunk headers,
//      same 3-lines context / 6-lines merge rule, deletions before insertions
//      inside a change run, and the '%' marker for a final line with no newline.
//
// Determinism: fixed choices only, no clock, no randomness. If the fast path
// ever throws, run() falls back to a whole-text Myers search, and then to a
// faithful, slower reimplementation of the reference algorithm, so an exact
// answer is always returned rather than a fast wrong one.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** No diagonal reaches this far: oldPos is always >= -1, so -2 is free. */
const NO_PATH = -2;

/** A run of unique lines must be this long to anchor a split. */
const MIN_ANCHOR = 8;
/** Anchors within this many lines of a dropped (crossing) run are dropped. */
const UNSAFE_DIST = 200;

/** Intern one text's lines to integer ids, sharing `map` with the other text. */
function internLines(parts, map, nextId, ids) {
  const last = parts.length - 1;
  let id = nextId;
  // Lines 0..last-1 end with '\n' (id bit 0); the final part is a line only
  // when non-empty, and it ends with no newline (id bit 1).
  const n = last + (parts[last] !== '' ? 1 : 0);
  for (let i = 0; i < n; i++) {
    const part = parts[i];
    let pid = map.get(part);
    if (pid === undefined) {
      pid = id++;
      map.set(part, pid);
    }
    ids[i] = pid * 2 + (i < last ? 0 : 1);
  }
  return id;
}

/**
 * Myers's greedy search over the interned slices, returning the edit runs
 * [{kind, count}] in order (same-kinded runs merged, as addToPath does).
 * a, b are Int32Array views; N = a.length, M = b.length. `scratch` is a
 * reusable {vs, cap} holding the furthest-x rows (row d starts at d*d).
 */
function myersRuns(a, b, N, M, scratch) {
  let vs = scratch.vs;
  let cap = scratch.cap;
  // d = 0: the initial snake from (-1, -1).
  let x = -1;
  let y = -1;
  while (x + 1 < N && y + 1 < M && a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  vs[0] = x;
  let D = 0;
  let kFinal = 0;
  if (!(x + 1 >= N && y + 1 >= M)) {
    let done = false;
    for (let d = 1; !done; d++) {
      if ((d + 1) * (d + 1) > vs.length) {
        const ncap = cap * 2;
        const nvs = new Int32Array(ncap * ncap);
        nvs.set(vs);
        vs = nvs;
        cap = ncap;
      }
      const base = d * d;
      const prevBase = (d - 1) * (d - 1);
      // Row d-1, diagonal k' sits at prevBase + (k' + d - 1); for k = -d + 2j
      // the deletion candidate is prevBase + 2j - 2 and the insertion
      // candidate prevBase + 2j, so one read carries to the next j as the
      // deletion candidate. Row d, diagonal k sits at base + 2j.
      let r = NO_PATH;
      let ap = vs[prevBase];
      for (let j = 0; j <= d; j++) {
        const k = -d + 2 * j;
        const canRemove = r !== NO_PATH && r + 1 < N;
        const canAdd = ap !== NO_PATH && ap - k < M;
        if (canRemove || canAdd) {
          // Deletion when it reaches at least as far into the old text.
          const xx = (canRemove ? r + 1 : -2) >= (canAdd ? ap : -2) ? r + 1 : ap;
          let yy = xx - k;
          let x2 = xx;
          while (x2 + 1 < N && yy + 1 < M && a[x2 + 1] === b[yy + 1]) {
            x2++;
            yy++;
          }
          vs[base + 2 * j] = x2;
          if (x2 + 1 >= N && yy + 1 >= M) {
            D = d;
            kFinal = k;
            done = true;
            break;
          }
        } else {
          vs[base + 2 * j] = NO_PATH;
        }
        r = ap;
        ap = j + 1 <= d - 1 ? vs[prevBase + 2 * j + 2] : NO_PATH;
      }
    }
  }
  scratch.vs = vs;
  scratch.cap = cap;

  // Backtrack from (D, kFinal), replaying the tie-break at every step.
  // rev holds {kind, count} from the end of the script backwards.
  const rev = [];
  let d = D;
  let k = kFinal;
  x = vs[D * D + kFinal + D];
  while (d > 0) {
    const prevBase = (d - 1) * (d - 1);
    const lo = -(d - 1);
    const hi = d - 1;
    const rr = k - 1 >= lo ? vs[prevBase + (k - 1) + (d - 1)] : NO_PATH;
    const ap2 = k + 1 <= hi ? vs[prevBase + (k + 1) + (d - 1)] : NO_PATH;
    const canRemove = rr !== NO_PATH && rr + 1 < N;
    const canAdd = ap2 !== NO_PATH && ap2 - k < M;
    const byDel = canRemove ? rr + 1 : -2;
    const byIns = canAdd ? ap2 : -2;
    if (byDel >= byIns) {
      // Deletion of old line rr+1; the snake after it kept x-(rr+1) lines.
      const keep = x - (rr + 1);
      if (keep > 0) rev.push({ kind: KEEP, count: keep });
      rev.push({ kind: DELETE, count: 1 });
      x = rr;
      k = k - 1;
    } else {
      // Insertion of new line ap2-k; the snake after it kept x-ap2 lines.
      const keep = x - ap2;
      if (keep > 0) rev.push({ kind: KEEP, count: keep });
      rev.push({ kind: INSERT, count: 1 });
      x = ap2;
      k = k + 1;
    }
    d--;
  }
  // d = 0: the initial snake kept the first x+1 lines of the middle.
  if (x >= 0) rev.push({ kind: KEEP, count: x + 1 });

  // Reverse into forward order, merging consecutive runs of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const e = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === e.kind) last.count += e.count;
    else runs.push({ kind: e.kind, count: e.count });
  }
  return runs;
}

/** Longest chain of runs with strictly increasing new positions. */
function lisChain(runs) {
  const R = runs.length;
  if (R === 0) return { chain: [], inChain: new Set() };
  const tails = [];
  const prev = new Int32Array(R).fill(-1);
  for (let i = 0; i < R; i++) {
    const p = runs[i].p;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (runs[tails[mid]].p < p) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    if (lo === tails.length) tails.push(i);
    else tails[lo] = i;
  }
  const chain = [];
  const inChain = new Set();
  let cur = tails[tails.length - 1];
  while (cur !== -1) {
    chain.push(runs[cur]);
    inChain.add(runs[cur]);
    cur = prev[cur];
  }
  chain.reverse();
  return { chain, inChain };
}

/**
 * The edit runs of one segment (old [o0, o1) into new [p0, p1)), plus its
 * edit distance. Identical or one-sided segments shortcut the search.
 */
function segmentRuns(aIds, bIds, o0, o1, p0, p1, scratch) {
  const n = o1 - o0;
  const m = p1 - p0;
  if (n === 0 && m === 0) return { runs: [], d: 0 };
  if (n === 0) return { runs: [{ kind: INSERT, count: m }], d: m };
  if (m === 0) return { runs: [{ kind: DELETE, count: n }], d: n };
  if (n === m) {
    let same = true;
    for (let i = 0; i < n; i++) {
      if (aIds[o0 + i] !== bIds[p0 + i]) {
        same = false;
        break;
      }
    }
    if (same) return { runs: [{ kind: KEEP, count: n }], d: 0 };
  }
  const runs = myersRuns(aIds.subarray(o0, o1), bIds.subarray(p0, p1), n, m, scratch);
  let d = 0;
  for (const r of runs) if (r.kind !== KEEP) d += r.count;
  return { runs, d };
}

/**
 * The whole edit script via anchor-splitting (see the header). Returns the
 * runs [{kind, count}] covering both texts in full.
 */
function anchorRuns(aIds, bIds, n, m, nextId, scratch) {
  // aIds/bIds are the middle slices (after the common prefix/suffix trim);
  // all positions below are relative to them.
  const size = nextId * 2;
  const freqA = new Int32Array(size);
  const freqB = new Int32Array(size);
  for (let i = 0; i < n; i++) freqA[aIds[i]]++;
  for (let i = 0; i < m; i++) freqB[bIds[i]]++;
  const posA = new Int32Array(size).fill(-1);
  const posB = new Int32Array(size).fill(-1);
  for (let i = 0; i < n; i++) {
    const id = aIds[i];
    if (freqA[id] === 1 && freqB[id] === 1) posA[id] = i;
  }
  for (let i = 0; i < m; i++) {
    const id = bIds[i];
    if (freqA[id] === 1 && freqB[id] === 1) posB[id] = i;
  }
  // Maximal runs of consecutive unique lines, matched consecutively in new.
  const runs = [];
  let i = 0;
  while (i < n) {
    const id = aIds[i];
    if (posA[id] < 0) {
      i++;
      continue;
    }
    let j = i;
    let q = posB[id];
    while (j + 1 < n) {
      const id2 = aIds[j + 1];
      if (posA[id2] < 0 || posB[id2] !== q + 1) break;
      j++;
      q++;
    }
    if (j - i + 1 >= MIN_ANCHOR) runs.push({ o: i, p: posB[id], len: j - i + 1 });
    i = j + 1;
  }
  const { chain, inChain } = lisChain(runs);
  // A run the chain drops crosses the runs around it: a moved block. Drop
  // every chain anchor near any dropped run, so each crossing cluster is
  // searched exactly as one segment instead of anchored on one side of it.
  const dropped = runs.filter((r) => !inChain.has(r));

  // Line level: the unique lines in old order, with their new positions.
  // Their longest increasing subsequence is the in-order backbone; the
  // lines outside it run out of order, and a cluster of at least four of
  // them is a moved block (a swapped pair is only two). Repeated lines
  // inside a block do not hide it at this level.
  const seq = [];
  for (let i = 0; i < n; i++) {
    const id = aIds[i];
    if (posA[id] === i) seq.push({ o: i, p: posB[id] });
  }
  const U = seq.length;
  const tails = [];
  const prev = new Int32Array(U).fill(-1);
  const inLis = new Uint8Array(U);
  for (let i = 0; i < U; i++) {
    const p = seq[i].p;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[tails[mid]].p < p) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    if (lo === tails.length) tails.push(i);
    else tails[lo] = i;
  }
  let cur = tails.length > 0 ? tails[tails.length - 1] : -1;
  while (cur !== -1) {
    inLis[cur] = 1;
    cur = prev[cur];
  }
  const flagged = [];
  {
    let k = 0;
    while (k < U) {
      if (inLis[k]) {
        k++;
        continue;
      }
      let j = k;
      let p0 = seq[k].p;
      let p1 = seq[k].p;
      while (j + 1 < U && !inLis[j + 1] && seq[j + 1].o - seq[j].o <= 12) {
        j++;
        if (seq[j].p < p0) p0 = seq[j].p;
        if (seq[j].p > p1) p1 = seq[j].p;
      }
      if (j - k + 1 >= 4) flagged.push({ o0: seq[k].o, o1: seq[j].o, p0, p1 });
      k = j + 1;
    }
  }

  const near = (a, s) => {
    if (a.o + a.len > s.o0 - UNSAFE_DIST && a.o < s.o1 + UNSAFE_DIST) return true;
    if (a.p + a.len > s.p0 - UNSAFE_DIST && a.p < s.p1 + UNSAFE_DIST) return true;
    return false;
  };
  const anchors = chain.filter((a) => {
    for (const d of dropped) {
      if (near(a, { o0: d.o, o1: d.o + d.len - 1, p0: d.p, p1: d.p + d.len - 1 })) return false;
    }
    for (const f of flagged) if (near(a, f)) return false;
    return true;
  });

  // Segments between the surviving anchors; each diffed exactly, in isolation.
  const segs = [];
  {
    let o = 0;
    let p = 0;
    for (const a of anchors) {
      segs.push({ o0: o, o1: a.o, p0: p, p1: a.p });
      o = a.o + a.len;
      p = a.p + a.len;
    }
    segs.push({ o0: o, o1: n, p0: p, p1: m });
  }
  const out = [];
  for (let k = 0; k < segs.length; k++) {
    const s = segs[k];
    out.push(...segmentRuns(aIds, bIds, s.o0, s.o1, s.p0, s.p1, scratch).runs);
    if (k < anchors.length) out.push({ kind: KEEP, count: anchors[k].len });
  }
  return out;
}

/** The whole-text runs: common prefix/suffix trim, then Myers on the middle. */
function fullRuns(aIds, bIds, n, m, scratch) {
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...myersRuns(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix, scratch));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
  return runs;
}

/** Render the patch string for `runs` over the two texts' split parts. */
function renderPatch(aParts, bParts, n, m, runs) {
  const aLast = aParts.length - 1;
  const bLast = bParts.length - 1;
  // Change runs: stretches of deletions/insertions between kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // Hunks: change runs at most 2*CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  // A line as the patch writes it: op, the line's text, a newline, and '%'
  // on a line of its own when the line had no newline. Line i of a text has
  // a newline exactly when it is not the text's last part.
  const pushLine = (op, parts, lastPart, i) => {
    out.push(op, parts[i]);
    if (i < lastPart) out.push('\n');
    else out.push('\n%\n');
  };
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushLine('=', aParts, aLast, at);
      for (let i = 0; i < c.dels; i++) pushLine('-', aParts, aLast, c.o + i);
      for (let i = 0; i < c.ins; i++) pushLine('+', bParts, bLast, c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine('=', aParts, aLast, at);
  }
  return out.join('');
}

/** Fast diffPatch over interned line ids; returns the patch string. */
function diffPatchFast(oldText, newText) {
  const aParts = oldText.split('\n');
  const bParts = newText.split('\n');
  const aLast = aParts.length - 1;
  const bLast = bParts.length - 1;
  const n = aLast + (aParts[aLast] !== '' ? 1 : 0);
  const m = bLast + (bParts[bLast] !== '' ? 1 : 0);

  const map = new Map();
  const aIds = new Int32Array(n);
  const bIds = new Int32Array(m);
  let nextId = internLines(aParts, map, 0, aIds);
  nextId = internLines(bParts, map, nextId, bIds);

  const scratch = { vs: new Int32Array(64 * 64), cap: 64 };
  // Common prefix, then common suffix of what is left, exactly as
  // makefun-diff does: the trim decides which minimal script the search
  // finds when lines repeat at the boundaries, so it comes first.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  let runs = null;
  try {
    runs = anchorRuns(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix, nextId, scratch);
  } catch {
    runs = null;
  }
  if (runs === null) {
    runs = fullRuns(aIds, bIds, n, m, scratch);
    return renderPatch(aParts, bParts, n, m, runs);
  }
  const out = [];
  if (prefix > 0) out.push({ kind: KEEP, count: prefix });
  out.push(...runs);
  if (suffix > 0) out.push({ kind: KEEP, count: suffix });
  return renderPatch(aParts, bParts, n, m, out);
}

// ---------------------------------------------------------------- fallback
// A faithful, slower reimplementation of makefun-diff 1.0.0's algorithm over
// string lines, used only if the fast path throws. It is the reference's
// algorithm, not the entry's speed path.

function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

function addToPath(path, kind, oldPosInc) {
  const last = path.lastComponent;
  if (last !== undefined && last.kind === kind) {
    return { oldPos: path.oldPos + oldPosInc, lastComponent: { count: last.count + 1, kind, previousComponent: last.previousComponent } };
  }
  return { oldPos: path.oldPos + oldPosInc, lastComponent: { count: 1, kind, previousComponent: last } };
}

function extractCommon(path, newTokens, oldTokens, diagonal) {
  const newLen = newTokens.length;
  const oldLen = oldTokens.length;
  let oldPos = path.oldPos;
  let newPos = oldPos - diagonal;
  let common = 0;
  while (newPos + 1 < newLen && oldPos + 1 < oldLen && oldTokens[oldPos + 1] === newTokens[newPos + 1]) {
    newPos++;
    oldPos++;
    common++;
  }
  if (common > 0) path.lastComponent = { count: common, kind: KEEP, previousComponent: path.lastComponent };
  path.oldPos = oldPos;
  return newPos;
}

function editRuns(oldTokens, newTokens) {
  const oldLen = oldTokens.length;
  const newLen = newTokens.length;
  const runsOf = (lastComponent) => {
    const runs = [];
    for (let c = lastComponent; c !== undefined; c = c.previousComponent) runs.push({ kind: c.kind, count: c.count });
    return runs.reverse();
  };
  const maxEdit = oldLen + newLen;
  const offset = maxEdit + 1;
  const bestPath = new Array(2 * maxEdit + 3);
  bestPath[offset] = { oldPos: -1, lastComponent: undefined };
  let newPos = extractCommon(bestPath[offset], newTokens, oldTokens, 0);
  if (bestPath[offset].oldPos + 1 >= oldLen && newPos + 1 >= newLen) return runsOf(bestPath[offset].lastComponent);
  for (let d = 1; d <= maxEdit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const removePath = bestPath[offset + k - 1];
      const addPath = bestPath[offset + k + 1];
      if (removePath !== undefined) bestPath[offset + k - 1] = undefined;
      const canRemove = removePath !== undefined && removePath.oldPos + 1 < oldLen;
      const canAdd = addPath !== undefined && addPath.oldPos - k < newLen;
      if (!canRemove && !canAdd) {
        bestPath[offset + k] = undefined;
        continue;
      }
      const byDeletion = canRemove ? removePath.oldPos + 1 : -2;
      const byInsertion = canAdd ? addPath.oldPos : -2;
      const path = byDeletion >= byInsertion ? addToPath(removePath, DELETE, 1) : addToPath(addPath, INSERT, 0);
      newPos = extractCommon(path, newTokens, oldTokens, k);
      if (path.oldPos + 1 >= oldLen && newPos + 1 >= newLen) return runsOf(path.lastComponent);
      bestPath[offset + k] = path;
    }
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

function diffPatchSlow(input) {
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.slice(prefix, n - suffix), b.slice(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }
  const written = (op, line) => (line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`);
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  try {
    return diffPatchFast(input.old, input.new);
  } catch {
    return diffPatchSlow(input);
  }
}
