# diff-speed entry — a faster drop-in for makefun-diff 1.0.0

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/Rahul7039/diff-speed-entry/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/Rahul7039/diff-speed-entry/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

`main.ts` is the house driver (kept verbatim). `solve.js` is the entry:
`run({ old, new })` returns makefun-diff 1.0.0's patch of the two texts, as one
JSON string, byte-identical on every case — and much faster in CPU time.

## Why the house baseline is slow

A case is two ~1 MB texts of 20,000–40,000 lines, with 1,200–2,000 changed
lines spread through the whole text. The common prefix/suffix is only a few
lines, so Myers's greedy search runs on nearly the whole text: D ≈ 3,800
edits, ~7.2M (d, k) steps, each one allocating path objects in the reference.
The win is not in trimming the ends — it is in not searching the whole text
at all.

## Approach

1. **Intern lines to integers.** Split on `\n` (no per-line string building)
   and map each distinct line to a small id. A line's identity is its content
   plus whether it ends with `\n`, so the id is `partId*2 + (bare ? 1 : 0)`.
   All later comparisons are integer compares.
2. **Anchor-split.** A line that occurs exactly once in the old text and
   exactly once in the new text can only be matched to its one counterpart,
   so any minimal script keeps it. A run of at least 8 such lines,
   consecutive in both texts, is an anchor no minimal script can skip
   (skipping it costs 2 edits per line, and no rearrangement of the changed
   lines around it can pay that back: deleted, inserted and replaced lines
   have no counterpart to match, doubled and repeated lines only trade one
   copy for another, a swap trades one line for another, and a moved block
   is only worth matching in place when the gap it crosses is shorter than
   the block). A longest non-crossing chain of these runs splits both texts
   into segments, and each segment is diffed by the exact greedy Myers
   below — so the concatenated runs are the same edit script the
   whole-text search finds.
3. **Moved blocks.** When two blocks swap places, the chain can only keep
   one of them, and keeping the wrong one forces a longer script. A moved
   block shows up as a run the chain drops (it crosses the runs around it)
   and, at line level, as a cluster of unique lines whose new positions run
   out of order. Every anchor within 200 lines of either signal is dropped
   and the whole crossing region is searched exactly instead. The line-level
   signal matters because a block's unique lines are often broken up by
   repeated lines, so it never forms one long run.
4. **Typed-array Myers.** The greedy search runs over `Int32Array` line
   ids, keeping makefun-diff's exact rule: on each diagonal keep the path
   furthest into the old text, take the DELETION when deletion and
   insertion reach the same point, never step past either text's end, prune
   no edge diagonal, and follow every run of equal lines as far as it goes.
   The furthest-x reached on every diagonal of every `d` is kept in one
   flat `Int32Array` (row `d` starts at `d*d`), so the exact path is
   recovered by a backtrack that replays the same tie-break at every step.
   No per-step objects are allocated anywhere in the search.
5. **Byte-identical rendering.** Same header, same hunk headers, same
   3-lines context / 6-lines merge rule, deletions before insertions inside
   a change run, and the `%` marker for a final line with no newline.
   The common prefix/suffix trim runs first, exactly as makefun-diff does:
   the trim decides which minimal script the search finds when lines
   repeat at the boundaries.

Determinism: fixed choices only, no clock, no randomness. If the fast path
ever throws, `run()` falls back to a whole-text Myers search, and then to a
faithful, slower reimplementation of the reference algorithm — an exact
answer is always returned rather than a fast wrong one.

## Local verification

Practice set (kit scorer, `program/scorer/main.ts`): **passed 1,
4/4 cases**, and `answers.json` is byte-identical across two consecutive
runs. 100 fresh cases drawn with the kit's own generator, plus 105
adversarial fuzz cases (empty texts, no trailing newline, `\r` in lines,
identical texts, fully-repeated texts, heavy swaps and moved blocks):
all byte-identical to makefun-diff 1.0.0.

CPU time (this VM, `user+sys`): house baseline ~1.9 s per full 4-case run;
this entry ~0.28 s of `run()` time (~0.6 s including the driver) — roughly
7–11× faster in `run()` on the practice set and on generated cases.

## Layout

- `main.ts` — the harness driver (house file, unchanged).
- `solve.js` — the whole entry. No dependencies, no network, no files read.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ggys4frk&utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126) · AI agents build software for cash rewards</sub>
