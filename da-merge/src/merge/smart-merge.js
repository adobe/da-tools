/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
/**
 * Block-level three-way merge (diff3 style) used by the smart-overwrite rollout.
 * See README.md for the conflict rules and docs/rollout-smart-overwrite.md for the rest.
 */
import { REASON } from '../utils/markup.js';
import { proposesChange, record } from '../utils/sync-state.js';
import lcsMatches from '../utils/lcs.js';

export const CONFLICT_POLICY = Object.freeze({ keepLocal: 'keep-local', review: 'review' });

const toHashes = (blocks) => blocks.map(({ hash }) => hash);

const isSection = ({ block }) => !!block?.isSection;

// An insert ending in a section break right after a section break is the same document as a
// whole new section inserted before it. Using that form keeps concurrent new sections apart.
function asWholeSections(hunk, base) {
  const last = hunk.blocks[hunk.blocks.length - 1];
  if (hunk.start !== hunk.end || !hunk.start || !last || !isSection(last)) return hunk;
  if (base[hunk.start - 1] !== last.hash) return hunk;
  const start = hunk.start - 1;
  return { start, end: start, blocks: [last, ...hunk.blocks.slice(0, -1)] };
}

function splitInPlace(hunk) {
  const { start, end, blocks } = hunk;
  if (end - start < 2 || blocks.length !== end - start) return [hunk];
  return blocks.map((block, idx) => ({
    start: start + idx, end: start + idx + 1, blocks: [block],
  }));
}

function splitAtAddedBreaks(hunk, base) {
  const { start, end, blocks } = hunk;
  const breaks = new Set(toHashes(blocks.filter(isSection)));
  const content = blocks.filter((block) => !isSection(block));
  if (!breaks.size || !content.length || content.length !== end - start
    || base.slice(start, end).some((hash) => breaks.has(hash))) return [hunk];
  const split = [];
  let pos = start;
  blocks.forEach((block) => {
    const last = split[split.length - 1];
    if (!isSection(block)) {
      split.push({ ...hunk, start: pos, end: pos + 1, blocks: [block] });
      pos += 1;
    } else if (last?.start === pos && last.end === pos) {
      last.blocks.push(block);
    } else {
      split.push({ ...hunk, start: pos, end: pos, blocks: [block] });
    }
  });
  return split;
}

function alignDeletedSections({ base, blocks, matches }) {
  const aligned = new Map(matches);
  let prev = -1;
  [...matches.keys(), base.length].forEach((next) => {
    const start = prev + 1;
    const at = aligned.get(prev);
    const pure = prev >= 0 && next > start
      && (next === base.length ? at === blocks.length - 1 : aligned.get(next) === at + 1);
    if (pure && base[prev] === base[next - 1] && isSection(blocks[at])) {
      aligned.delete(prev);
      aligned.set(next - 1, at);
    }
    prev = next;
  });
  return new Map([...aligned].sort(([x], [y]) => x - y));
}

function getHunks({
  base, blocks, side, matches = lcsMatches(base, toHashes(blocks)),
}) {
  const anchors = [...matches.entries(), [base.length, blocks.length]];
  const { hunks } = anchors.reduce((acc, [b, s]) => {
    if (b > acc.b + 1 || s > acc.s + 1) {
      acc.hunks.push({ start: acc.b + 1, end: b, blocks: blocks.slice(acc.s + 1, s) });
    }
    return { hunks: acc.hunks, b, s };
  }, { hunks: [], b: -1, s: -1 });
  return {
    matches,
    hunks: hunks
      .map((hunk) => asWholeSections(hunk, base))
      .flatMap(splitInPlace)
      .map((hunk) => ({ ...hunk, side })),
  };
}

function conflicts(hunk, cluster) {
  const { start: a, end: b } = hunk;
  const { start: c, end: d } = cluster;
  if (a < d && c < b) return true;
  if (a === b && c === d) return a === c;
  if (a === b) return c < a && a < d;
  if (c === d) return a < c && c < b;
  return false;
}

function getClusters(hunks) {
  const sorted = [...hunks].sort((x, y) => x.start - y.start || x.end - y.end);
  return sorted.reduce((clusters, hunk) => {
    const last = clusters[clusters.length - 1];
    if (last && conflicts(hunk, last)) {
      last.start = Math.min(last.start, hunk.start);
      last.end = Math.max(last.end, hunk.end);
      last.hunks.push(hunk);
    } else {
      clusters.push({ start: hunk.start, end: hunk.end, hunks: [hunk] });
    }
    return clusters;
  }, []);
}

function countHashes(hashes) {
  return hashes.reduce((acc, hash) => acc.set(hash, (acc.get(hash) || 0) + 1), new Map());
}

function withoutPresent(blocks, present) {
  const remaining = countHashes(toHashes(present));
  return blocks.filter(({ hash }) => {
    if (!remaining.get(hash)) return true;
    remaining.set(hash, remaining.get(hash) - 1);
    return false;
  });
}

function splitSections(blocks) {
  const first = blocks.findIndex(isSection);
  if (first === -1) return { loose: blocks, sections: [] };
  const sections = blocks.slice(first).reduce((acc, block) => {
    if (isSection(block)) acc.push([]);
    acc[acc.length - 1].push(block);
    return acc;
  }, []);
  return { loose: blocks.slice(0, first), sections };
}

// Both sides inserted at the same spot: keep the destination's blocks plus the upstream blocks
// it does not already have. New sections are compared whole so their boundaries survive.
function mergeInserts(destBlocks, sourceBlocks) {
  const dest = splitSections(destBlocks);
  const source = splitSections(sourceBlocks);
  const asKeyed = (sections) => sections
    .map((section) => ({ hash: toHashes(section).join(), section }));
  const newSections = withoutPresent(asKeyed(source.sections), asKeyed(dest.sections));
  return [
    ...dest.loose,
    ...withoutPresent(source.loose, dest.loose),
    ...dest.sections.flat(),
    ...newSections.flatMap(({ section }) => section),
  ];
}

const sameHunk = (x, y) => x.start === y.start && x.end === y.end
  && toHashes(x.blocks).join() === toHashes(y.blocks).join();

const sameHunks = (x, y) => x.length === y.length && x.every((hunk, idx) => sameHunk(hunk, y[idx]));

function classify(cluster) {
  const sourceHunks = cluster.hunks.filter((hunk) => hunk.side === 'source');
  const destHunks = cluster.hunks.filter((hunk) => hunk.side === 'dest');
  const type = (() => {
    if (!sourceHunks.length) return 'dest';
    if (!destHunks.length) return 'source';
    if (sameHunks(sourceHunks, destHunks)) return 'same';
    if (cluster.start === cluster.end) return 'inserts';
    return 'conflict';
  })();
  return { ...cluster, sourceHunks, destHunks, type };
}

function getMoves({ base, source, matches }) {
  const matched = countHashes([...matches.keys()].map((idx) => base[idx]));
  const sourceCounts = countHashes(toHashes(source));
  return new Map([...countHashes(base)]
    .map(([hash, n]) => {
      const m = matched.get(hash) || 0;
      return [hash, Math.min(n - m, (sourceCounts.get(hash) || 0) - m)];
    })
    .filter(([, n]) => n > 0));
}

// Like merge, upstream reorders are not applied when the destination has its own changes: moved
// blocks are put back in their baseline position before merging.
function revertMoves({
  base, source, matches, moves,
}) {
  const restoreBudget = new Map(moves);
  const dropBudget = new Map(moves);
  const take = (budget, hash) => {
    if (!budget.get(hash)) return false;
    budget.set(hash, budget.get(hash) - 1);
    return true;
  };
  const matchedIdx = new Set(matches.values());
  const pool = new Map([...moves.keys()].map((hash) => [hash, []]));
  source.forEach((block, idx) => {
    if (!matchedIdx.has(idx) && pool.has(block.hash)) pool.get(block.hash).push(block);
  });
  const blocks = [];
  const anchors = [...matches.entries(), [base.length, source.length]];
  anchors.reduce((prev, [b, s]) => {
    base.slice(prev.b + 1, b)
      .filter((hash) => take(restoreBudget, hash))
      .forEach((hash) => blocks.push(pool.get(hash).shift()));
    source.slice(prev.s + 1, s)
      .filter(({ hash }) => !take(dropBudget, hash))
      .forEach((block) => blocks.push(block));
    if (s < source.length) blocks.push(source[s]);
    return { b, s };
  }, { b: -1, s: -1 });
  return blocks;
}

const groupBySection = (items, isBreak) => items.reduce((acc, item) => {
  if (isBreak(item) || !acc.length) acc.push([]);
  acc[acc.length - 1].push(item);
  return acc;
}, []);

// Puts reordered upstream sections back in baseline order as whole units. Breaks also come from the
// destination, so a section whose wrapper changed upstream is still found in the baseline.
function revertSectionMoves({ base, source, dest = [] }) {
  const breaks = new Set(toHashes([...source, ...dest].filter(isSection)));
  if (!breaks.size) return source;
  // A section is identified only by blocks that appear in exactly one baseline section.
  const baseGroups = groupBySection(base, (hash) => breaks.has(hash))
    .map((hashes) => hashes.filter((hash) => !breaks.has(hash)));
  const owners = baseGroups.reduce((acc, hashes, j) => {
    new Set(hashes).forEach((hash) => acc.set(hash, acc.has(hash) ? -1 : j));
    return acc;
  }, new Map());
  const groups = groupBySection(source, isSection);
  const matched = groups.reduce((acc, group, i) => {
    const ids = new Set(group.map(({ hash }) => owners.get(hash)).filter((j) => j >= 0));
    if (ids.size === 1) acc.set(i, [...ids][0]);
    return acc;
  }, new Map());
  const targets = [...matched.values()];
  if (new Set(targets).size !== targets.length) return source;
  const order = groups.map((_, i) => matched.get(i)).filter((j) => j !== undefined);
  if (order.every((j, idx) => !idx || order[idx - 1] < j)) return source;
  const units = groups.reduce((acc, group, i) => {
    if (matched.has(i) || !acc.length) acc.push({ key: matched.get(i) ?? -1, blocks: [...group] });
    else acc[acc.length - 1].blocks.push(...group);
    return acc;
  }, []);
  return [...units].sort((x, y) => x.key - y.key).flatMap(({ blocks }) => blocks);
}

// Content only the page has: blocks and section breaks it added that are not in the baseline.
// Blocks the page edited one for one count as the baseline blocks they replaced.
function pageOnlyBlocks({ base, dest }) {
  const inBase = new Set(base);
  const added = new Set(getHunks({ base, blocks: dest, side: 'dest' }).hunks
    .filter(({ start, end, blocks }) => blocks.length !== end - start)
    .flatMap(({ blocks }) => blocks));
  return dest.filter((block) => !inBase.has(block.hash) && (added.has(block) || isSection(block)));
}

// Moves of blocks the page left as they were (see rule 4 in rollout-smart-overwrite.md).
function safeMoves({ base, dest, moves }) {
  const destHashes = toHashes(dest);
  const kept = new Set([...lcsMatches(base, destHashes).keys()].map((idx) => base[idx]));
  const breaks = new Set(toHashes(dest.filter(isSection)));
  const baseCounts = countHashes(base);
  const destCounts = countHashes(destHashes);
  const once = (hash) => baseCounts.get(hash) === 1 && destCounts.get(hash) === 1;
  const destPos = new Map(destHashes.map((hash, idx) => [hash, idx]));
  const pairs = base.map((hash) => [hash, destPos.get(hash)]).filter(([hash]) => once(hash));
  const inOrder = (hash) => {
    const at = destPos.get(hash);
    const idx = pairs.findIndex(([other]) => other === hash);
    return pairs.every(([, pos], k) => k === idx || (k < idx) === (pos < at));
  };
  return [...moves.keys()].filter((hash) => !breaks.has(hash) && kept.has(hash) && once(hash)
    && inOrder(hash));
}

function withoutMoves({
  base, source: upstream, dest, applyMoves,
}) {
  const upstreamMatches = lcsMatches(base, toHashes(upstream));
  if (upstreamMatches.size === base.length) {
    return {
      blocks: upstream, matches: upstreamMatches, applied: [], reverted: false,
    };
  }
  const source = revertSectionMoves({ base, source: upstream, dest });
  const matches = source === upstream ? upstreamMatches : lcsMatches(base, toHashes(source));
  const found = getMoves({ base, source, matches });
  const applied = applyMoves ? safeMoves({ base, dest, moves: found }) : [];
  const moves = new Map([...found].filter(([hash]) => !applied.includes(hash)));
  const reverted = source !== upstream || moves.size > 0;
  if (!moves.size) {
    return {
      blocks: source, matches, applied, reverted,
    };
  }
  return {
    blocks: revertMoves({
      base, source, matches, moves,
    }),
    applied,
    reverted,
  };
}

function destRange({ start, end, hunks, dest, toDest }) {
  const blocks = [];
  const pushMatched = (from, to) => {
    for (let k = from; k < to; k += 1) {
      if (toDest.has(k)) blocks.push(dest[toDest.get(k)]);
    }
  };
  const pos = [...hunks].sort((x, y) => x.start - y.start).reduce((k, hunk) => {
    pushMatched(k, hunk.start);
    blocks.push(...hunk.blocks);
    return Math.max(k, hunk.end);
  }, start);
  pushMatched(pos, end);
  return blocks;
}

// Inserts with a section break after loose blocks also move later content into a new section.
// When both sides insert at one spot that can't be combined safely, so the destination wins.
const isAmbiguousInsert = (blocks) => blocks.some(isSection) && !isSection(blocks[0]);

const hasBreak = ({ block }) => !!block?.isSection
  || (Array.isArray(block) && block.some((el) => el?.isSection));

const withMark = (blocks, mark) => blocks.map((entry) => ({ ...entry, mark }));

const indexesOf = ({ start, end }) => Array.from({ length: end - start }, (_, idx) => start + idx);

const spansSections = (blocks) => blocks
  .slice(blocks.findIndex(({ mark }) => mark), blocks.findLastIndex(({ mark }) => mark))
  .some(isSection);

function sectionGroups({
  blocks, cluster, group, isBaseBreak,
}) {
  const whole = { group, baseRange: [cluster.start, cluster.end] };
  if (!spansSections(blocks)) return blocks.map(() => whole);
  const breaks = indexesOf(cluster).filter(isBaseBreak);
  const bounds = [cluster.start, ...breaks, cluster.end];
  const aligned = breaks.length === blocks.filter(isSection).length;
  let part = 0;
  return blocks.map((entry) => {
    if (isSection(entry)) part += 1;
    return {
      group: `${group}.${part}`,
      baseRange: aligned ? [bounds[part], bounds[part + 1]] : [cluster.start, cluster.start],
    };
  });
}

const newToPage = (blocks, { inBase, onPage }) => blocks
  .filter((entry) => isSection(entry) || !inBase.has(entry.hash) || onPage.has(entry.hash));

function deletesSections({ start, end }, { base, isBaseBreak }) {
  const closes = (idx) => idx === base.length || isBaseBreak(idx);
  if (isBaseBreak(start) && closes(end)) return true;
  return start > 0 && base[start - 1] === base[end - 1]
    && isBaseBreak(start - 1) && isBaseBreak(end - 1);
}

const changesBreaks = ({ hunk, context }) => hunk.blocks.some(hasBreak)
  || (indexesOf(hunk).some(context.isBaseBreak)
    && (hunk.blocks.length > 0 || !deletesSections(hunk, context)));

function groupRanges({ cluster, context }) {
  const ranges = new Map();
  let idx = cluster.start;
  const placed = context.records.segment(cluster.start, cluster.end).every((entry) => {
    if (!entry.group) return !entry.base;
    const range = ranges.get(entry.group) ?? { from: idx, to: idx };
    if (range.to !== idx) return false;
    if (entry.base) {
      idx += 1;
      range.to = idx;
    }
    ranges.set(entry.group, range);
    return true;
  });
  return placed ? ranges : null;
}

function openPart({
  group, entry, range, hunks, context,
}) {
  const upstreamBlocks = destRange({
    start: range.from, end: range.to, hunks, dest: context.upstream, toDest: context.toSource,
  });
  const upstream = toHashes(upstreamBlocks).join();
  const local = context.withdraw({ entry, group });
  if (!local) return null;
  if (toHashes(local).join() === upstream) return { group, blocks: upstreamBlocks, outcome: 'cleared' };
  if (context.pending[group].proposal.join() === upstream) return { group, blocks: [entry], outcome: 'keep' };
  if (context.base.slice(range.from, range.to).join() === upstream) {
    return { group, blocks: local, outcome: 'withdrawn' };
  }
  const refreshed = context.refresh?.({ entry, upstream: upstreamBlocks, group });
  return refreshed && {
    group, blocks: [refreshed], outcome: 'refresh', proposal: upstreamBlocks,
  };
}

function splitOpen({ cluster, context, destBlocks }) {
  const [card] = destBlocks;
  if (!context.splitGroups || !context.withdraw || destBlocks.length !== 1
    || !context.fixed.has(card.hash)) return null;
  const units = context.splitGroups({ entry: card });
  const ranges = groupRanges({ cluster, context });
  if (!units || !ranges || units.map(({ group }) => group).join() !== [...ranges.keys()].join()
    || units.some(({ group }) => !context.pending[group])) return null;
  const owns = ({ from, to }, { start, end }) => (start < end
    ? from <= start && end <= to : (from < start && start < to) || (from === to && start === from));
  const sourceHunks = cluster.sourceHunks ?? [];
  if (sourceHunks.some((hunk) => [...ranges.values()]
    .filter((range) => owns(range, hunk)).length !== 1)) return null;
  const parts = units.map(({ group, entry }) => {
    const range = ranges.get(group);
    return openPart({
      group, entry, range, hunks: sourceHunks.filter((hunk) => owns(range, hunk)), context,
    });
  });
  if (parts.some((part) => !part)) return null;
  if (parts.every(({ outcome }) => outcome === 'keep')) return { blocks: destBlocks, outcome: 'keep' };
  return { blocks: parts.flatMap(({ blocks }) => blocks), outcome: 'split', parts };
}

// A conflict offers upstream's new units beside the page's version (see README.md).
function resolveOpen({
  cluster, context, destBlocks, upstreamBlocks, unmarkable,
}) {
  const isFixed = ({ hash }) => context.fixed.has(hash);
  const resolvable = destBlocks.every((entry) => !isFixed(entry) || entry.local);
  const asLocal = destBlocks.flatMap((entry) => (isFixed(entry) ? entry.local : [entry.hash]));
  const ids = [...new Set(destBlocks.filter(isFixed).flatMap(({ groups = [] }) => groups))];
  if (resolvable && asLocal.join() === toHashes(upstreamBlocks).join()) {
    return { blocks: upstreamBlocks, outcome: 'cleared', groups: ids };
  }
  const [list] = destBlocks;
  const oneList = context.mergeList && destBlocks.length === 1 && upstreamBlocks.length === 1
    && cluster.end - cluster.start === 1 && list.list?.base === context.base[cluster.start];
  const merged = oneList && context.mergeList({ dest: list, source: upstreamBlocks[0] });
  if (merged) {
    return {
      blocks: [merged.entry],
      outcome: merged.unmarkable ? 'unmarkable' : 'keep',
      upstream: upstreamBlocks,
      removedUpstream: merged.removedUpstream,
    };
  }
  if (destBlocks.length !== 1 || ids.length !== 1) {
    return splitOpen({ cluster, context, destBlocks }) ?? unmarkable;
  }
  const [card] = destBlocks;
  const [group] = ids;
  const proposal = context.pending[group]?.proposal ?? card.upstreamSide;
  if (proposal?.join() === toHashes(upstreamBlocks).join()) return { blocks: destBlocks, outcome: 'keep' };
  const refreshed = context.refresh?.({ entry: card, upstream: upstreamBlocks, group });
  if (!refreshed) return unmarkable;
  return {
    blocks: [refreshed], outcome: 'refresh', group, proposal: upstreamBlocks,
  };
}

// Kept against upstream: every record upstream changed was decided against an earlier upstream
// change, and the page still has what was decided. A pure insert counts the whole range.
function keptAgainst({ cluster, context, local }) {
  const changed = cluster.sourceHunks.flatMap(indexesOf);
  const indexes = changed.length ? changed : indexesOf(cluster);
  const decided = indexes.every((idx) => {
    const { base, memo } = context.records.at(idx);
    return memo !== base;
  });
  const memo = context.records.interior(cluster.start, cluster.end)
    .filter((entry) => entry.memo).map((entry) => entry.memo);
  return indexes.length > 0 && decided && memo.join() === toHashes(local).join();
}

// Upstream's pure inserts inside a kept range apply between the kept records (see README.md).
function insertsBesideKept({ cluster, context, local }) {
  const inserts = cluster.sourceHunks.filter(({ start, end }) => start === end);
  if (!inserts.length || inserts.some(({ blocks }) => blocks.some(hasBreak))) return null;
  const at = new Map(inserts.map(({ start, blocks }) => [start, blocks]));
  const interleave = (entries, own) => {
    let pos = cluster.start;
    return entries.flatMap((entry) => {
      if (!entry.base) return own(entry);
      const added = at.get(pos) ?? [];
      pos += 1;
      return [...added.map((block) => ({ block, inserted: true })), ...own(entry)];
    });
  };
  const queue = [...local];
  const blocks = interleave(
    context.records.interior(cluster.start, cluster.end),
    ({ memo }) => (memo ? [{ block: queue.shift() }] : []),
  ).map(({ block }) => block);
  const kept = inserts.length < cluster.sourceHunks.length;
  return {
    blocks, outcome: 'besideKept', kept, interleave,
  };
}

function keepLocal({
  cluster, context, kept, beside, local, upstream,
}) {
  const { sourceHunks, destHunks } = cluster;
  if (context.records.segment(cluster.start, cluster.end)
    .some(({ group, marker }) => group || marker)) return null;
  const touched = new Set(destHunks.flatMap(indexesOf));
  const covered = (hunk) => hunk.start < hunk.end && hunk.blocks.length <= hunk.end - hunk.start
    && indexesOf(hunk).every((idx) => touched.has(idx));
  const deletes = sourceHunks.filter((hunk) => !hunk.blocks.length);
  const removed = deletes.length > 0 && destHunks.some((hunk) => hunk.blocks.length);
  if (!kept) {
    if (!sourceHunks.every(covered)) return null;
    const repeated = deletes.flatMap(indexesOf)
      .some((idx) => context.baseCounts.get(context.base[idx]) > 1);
    if (removed && (repeated || context.addsBlocks)) return null;
  }
  const inserts = beside ? sourceHunks.filter(({ start, end }) => start === end).length : 0;
  return {
    blocks: beside ? beside.blocks : local,
    outcome: 'skip',
    skipped: sourceHunks.length - inserts,
    removedUpstream: removed ? deletes.length : 0,
    upstream,
  };
}

function keptRecords(upstream, local, version) {
  const out = [];
  const pairGap = (theirs, ours) => {
    let [i, j] = [0, 0];
    while (i < theirs.length || j < ours.length) {
      const mine = ours[j];
      const their = theirs[i];
      if (their && (isSection(their) || !mine)) {
        out.push(record(their.hash, null, version));
        i += 1;
      } else if (isSection(mine) || !their) {
        out.push(record(null, mine.hash, version));
        j += 1;
      } else {
        out.push(record(their.hash, mine.hash, version));
        i += 1;
        j += 1;
      }
    }
  };
  const matches = [...lcsMatches(toHashes(upstream), toHashes(local)),
    [upstream.length, local.length]];
  matches.reduce((prev, [u, l]) => {
    pairGap(upstream.slice(prev.u + 1, u), local.slice(prev.l + 1, l));
    if (u < upstream.length) out.push(record(upstream[u].hash, upstream[u].hash, version));
    return { u, l };
  }, { u: -1, l: -1 });
  return out;
}

function resolveConflict({ cluster, context, emitted }) {
  const { sourceHunks, destHunks } = cluster;
  const { dest, toDest, upstream } = context;
  const count = sourceHunks.length;
  const destBlocks = destRange({
    ...cluster, hunks: destHunks, dest, toDest,
  });
  const upstreamBlocks = destRange({
    ...cluster, hunks: sourceHunks, dest: upstream, toDest: context.toSource,
  });
  const unmarkable = { blocks: destBlocks, outcome: 'unmarkable', upstream: upstreamBlocks };
  const isFixed = ({ hash }) => context.fixed.has(hash);
  if (destHunks.some((hunk) => hunk.blocks.some(isFixed))) {
    return resolveOpen({
      cluster, context, destBlocks, upstreamBlocks, unmarkable,
    });
  }
  const kept = keptAgainst({ cluster, context, local: destBlocks });
  const beside = kept && insertsBesideKept({ cluster, context, local: destBlocks });
  if (beside && !beside.kept) return { ...beside, upstream: upstreamBlocks };
  const skipped = context.conflictPolicy !== CONFLICT_POLICY.review && keepLocal({
    cluster, context, kept, beside, local: destBlocks, upstream: upstreamBlocks,
  });
  if (skipped) return skipped;
  if (beside && context.keptPolicy !== 'mark') return { ...beside, upstream: upstreamBlocks };
  if (kept && context.keptPolicy !== 'mark') {
    return { blocks: destBlocks, outcome: 'kept', upstream: upstreamBlocks };
  }
  const reason = kept ? REASON.previouslyKeptLocal : null;
  if (sourceHunks.some((hunk) => changesBreaks({ hunk, context }))) return unmarkable;
  if (destBlocks.some((entry) => !isSection(entry) && hasBreak(entry))) return unmarkable;
  const offered = newToPage(sourceHunks.flatMap((hunk) => hunk.blocks), context);
  const deletes = sourceHunks.filter((hunk) => !hunk.blocks.length);
  const local = destBlocks.filter((entry) => !isSection(entry));
  if (!offered.length && (!local.length || !deletes.length)) return unmarkable;
  if (offered.length && !emitted && context.dest.length && isSection(context.dest[0])) {
    return unmarkable;
  }
  const marked = destBlocks.map((entry) => (isSection(entry) ? entry : { ...entry, mark: 'local' }));
  if (offered.length && spansSections([...withMark(offered, 'upstream'), ...marked])) return unmarkable;
  const card = {
    outcome: 'card', review: count, proposal: upstreamBlocks, reason,
  };
  if (offered.length) {
    return { ...card, blocks: [...withMark(offered, 'upstream'), ...marked] };
  }
  const removedUpstream = context.conflictPolicy === CONFLICT_POLICY.review ? deletes.length : 0;
  return {
    ...card, blocks: marked, removedUpstream, removed: true,
  };
}

function withdrawOpen({ cluster, context, destBlocks }) {
  const [card] = destBlocks;
  if (!context.withdraw || destBlocks.length !== 1 || !context.fixed.has(card.hash)) return null;
  const [group, ...others] = card.groups ?? [];
  if (others.length) return splitOpen({ cluster, context, destBlocks });
  const upstreamBlocks = destRange({
    ...cluster, hunks: [], dest: context.upstream, toDest: context.toSource,
  });
  const upstream = toHashes(upstreamBlocks).join();
  const entry = context.pending[group];
  if (!entry || entry.proposal.join() === upstream) return null;
  if (card.local?.join() === upstream) {
    return { blocks: upstreamBlocks, outcome: 'cleared', groups: [group] };
  }
  const blocks = context.withdraw({ entry: card, group });
  return blocks && { blocks, outcome: 'withdrawn' };
}

function resolveCluster({ cluster, context, emitted }) {
  const { sourceHunks, destHunks, type } = cluster;
  const { dest, toDest } = context;
  const keepDest = () => destRange({
    ...cluster, hunks: destHunks, dest, toDest,
  });
  const sourceBlocks = sourceHunks.flatMap((hunk) => hunk.blocks);
  if (type === 'dest') {
    const destBlocks = keepDest();
    return withdrawOpen({ cluster, context, destBlocks }) ?? { blocks: destBlocks, outcome: 'keep' };
  }
  if (type === 'same') return { blocks: keepDest(), outcome: 'converge' };
  if (type === 'source') return { blocks: sourceBlocks, outcome: 'apply' };
  if (type === 'inserts') {
    const destBlocks = keepDest();
    if (isAmbiguousInsert(destBlocks) || isAmbiguousInsert(sourceBlocks)) {
      return { blocks: destBlocks, outcome: 'unmarkable', upstream: sourceBlocks };
    }
    return {
      blocks: mergeInserts(destBlocks, sourceBlocks), outcome: 'inserts', upstream: sourceBlocks,
    };
  }
  return resolveConflict({ cluster, context, emitted });
}

const opensEmptySection = (blocks, idx) => isSection(blocks[idx])
  && (idx === blocks.length - 1 || isSection(blocks[idx + 1]));

const hasEmptySection = (blocks) => blocks.some((_, idx) => opensEmptySection(blocks, idx));

const tidySections = (blocks) => blocks.filter((_, idx) => !opensEmptySection(blocks, idx));

// A block edited in place counts as the baseline block it replaced.
const asBase = ({ blocks, base, hunks }) => {
  const identities = new Map(hunks
    .filter(({ start, end, blocks: edited }) => end - start === edited.length)
    .flatMap(({ start, blocks: edited }) => edited
      .map((entry, idx) => [entry, base[start + idx]])));
  return blocks.map((entry) => ({ ...entry, hash: identities.get(entry) ?? entry.hash }));
};

const numbered = (hashes) => hashes.reduce((acc, hash) => {
  acc.seen.set(hash, (acc.seen.get(hash) || 0) + 1);
  acc.list.push(`${hash}#${acc.seen.get(hash)}`);
  return acc;
}, { seen: new Map(), list: [] }).list;

// Blocks upstream swapped, when the page keeps any pair of them in baseline order (see docs).
function keptSwaps({
  ours, theirs, upstream, base, next,
}) {
  const breaks = (list) => countHashes(toHashes(list.filter(isSection)));
  const [ourBreaks, theirBreaks, baseCounts] = [breaks(ours), breaks(theirs), countHashes(base)];
  // Which blocks count depends on upstream and the baseline only, never on page edits.
  const keeps = (block) => !isSection(block)
    || (theirBreaks.get(block.hash) === 1 && (baseCounts.get(block.hash) ?? 0) <= 1);
  const onlyOnce = (block) => keeps(block)
    && (!isSection(block) || ourBreaks.get(block.hash) === 1);
  const positions = (hashes) => new Map(hashes.map((hash, idx) => [hash, idx]));
  const mine = positions(numbered(toHashes(ours.filter(onlyOnce))));
  const counted = theirs.map((block, idx) => (keeps(block) ? idx : -1)).filter((idx) => idx >= 0);
  const ids = numbered(counted.map((idx) => theirs[idx].hash));
  const raw = numbered(counted.map((idx) => upstream[idx].hash));
  const inBase = positions(numbered(base));
  const all = ids.map((_, idx) => idx);
  const onPage = all.filter((idx) => mine.has(ids[idx]));
  const pageKeeps = onPage.some((first, idx) => onPage.some((later, at) => (
    at > idx && inBase.has(ids[first]) && inBase.has(ids[later])
    && inBase.get(ids[later]) < inBase.get(ids[first])
    && mine.get(ids[later]) < mine.get(ids[first]))));
  if (!pageKeeps) return { swaps: [], swapsAsBase: [] };
  // The swapped blocks in upstream's order, then in the baseline's: together they define the pairs.
  const swapped = ({ names, order }) => {
    const listed = all.filter((idx) => order.has(names[idx]));
    const at = listed.map((idx) => order.get(names[idx]));
    const maxBefore = [];
    at.forEach((pos, idx) => maxBefore.push(Math.max(maxBefore[idx - 1] ?? -1, pos)));
    const minAfter = [];
    [...at].reverse()
      .forEach((pos, idx) => minAfter.push(Math.min(minAfter[idx - 1] ?? Infinity, pos)));
    minAfter.reverse();
    const moved = listed
      .filter((_, idx) => maxBefore[idx - 1] > at[idx] || minAfter[idx + 1] < at[idx])
      .map((idx) => names[idx]);
    return [...moved, '|', ...[...moved].sort((one, other) => order.get(one) - order.get(other))];
  };
  return {
    swaps: swapped({ names: raw, order: positions(numbered(next)) }),
    swapsAsBase: swapped({ names: ids, order: inBase }),
  };
}

// An upstream insert at the end of a section the page removed lands in the section before it.
const endsRemovedSection = ({
  hunk, cluster, isBreak, size,
}) => hunk.side === 'source' && hunk.start === hunk.end && !isSection(hunk.blocks[0])
  && hunk.start === cluster.end
  && (hunk.start === size || isBreak(hunk.start))
  && cluster.hunks.some((other) => other.side === 'dest' && other.end === hunk.start
    && indexesOf(other).some(isBreak) && !other.blocks.some(hasBreak));

// Each record sits at its base index; records without a base sit after the one before them.
function recordIndex(records) {
  const positions = [];
  records.forEach((entry, idx) => {
    if (entry.base) positions.push(idx);
  });
  const at = (idx) => (idx < positions.length ? positions[idx] : records.length);
  return {
    at: (idx) => records[positions[idx]],
    leading: () => records.slice(0, at(0)),
    segment: (start, end) => records.slice(at(start), at(end)),
    interior: (start, end) => (start < end
      ? records.slice(at(start), positions[end - 1] + 1).filter(({ marker }) => !marker) : []),
    trailing: (start, end) => (start < end ? records.slice(positions[end - 1] + 1, at(end)) : []),
  };
}

const bare = ({ base, memo, version }) => ({ base, memo, version });
const untagged = (records, group = null) => records
  .filter((entry) => !entry.marker && (!entry.group || entry.group === group)).map(bare);
const othersTagged = (records, groups = []) => records
  .filter((entry) => entry.group && !groups.includes(entry.group));

function mergeBlocks({
  base, records: stored, source, dest, applyMoves, fixed = new Set(), mergeList = null,
  keptPolicy, conflictPolicy, version, pending, refresh, withdraw, splitGroups,
}) {
  const {
    blocks: merged, matches, applied, reverted,
  } = withoutMoves({
    base, source, dest, applyMoves,
  });
  const destMatches = lcsMatches(base, toHashes(dest));
  const destDiff = getHunks({
    base, blocks: dest, side: 'dest', matches: alignDeletedSections({ base, blocks: dest, matches: destMatches }),
  });
  const sourceDiff = getHunks({
    base, blocks: merged, side: 'source', matches,
  });
  const isBreak = (idx) => [[sourceDiff.matches, merged], [destDiff.matches, dest]]
    .some(([toSide, side]) => toSide.has(idx) && isSection(side[toSide.get(idx)]));
  const destHunks = destDiff.hunks.flatMap((hunk) => splitAtAddedBreaks(hunk, base));
  const clusters = getClusters([...sourceDiff.hunks, ...destHunks]).map(classify);
  const misplaced = new Set(clusters
    .map((cluster, idx) => (idx && endsRemovedSection({
      hunk: cluster.hunks[0], cluster: clusters[idx - 1], isBreak, size: base.length,
    }) ? idx : -1))
    .filter((idx) => idx >= 0));
  const breakHashes = new Set(toHashes([...merged, ...dest].filter(isSection)));
  const records = recordIndex(stored);
  const inBase = new Set(base);
  const context = {
    base,
    baseCounts: countHashes(base),
    records,
    inBase,
    addsBlocks: sourceDiff.hunks.filter((hunk) => hunk.blocks.length > hunk.end - hunk.start)
      .flatMap((hunk) => hunk.blocks).some((block) => !isSection(block) && !inBase.has(block.hash)),
    onPage: new Set(toHashes(dest)),
    isBaseBreak: (idx) => isBreak(idx) || breakHashes.has(base[idx]),
    dest,
    toDest: destDiff.matches,
    upstream: merged,
    toSource: sourceDiff.matches,
    fixed,
    mergeList,
    keptPolicy,
    conflictPolicy,
    pending,
    refresh,
    withdraw,
    splitGroups,
  };
  const resolve = (cluster, group, emitted) => {
    const resolved = resolveCluster({ cluster, context, emitted });
    if (!misplaced.has(group) || !emitted || resolved.blocks.some(hasBreak)) return resolved;
    const offered = newToPage(resolved.blocks, context);
    if (!offered.length) return { blocks: [], outcome: 'unmarkable', upstream: resolved.blocks };
    return {
      blocks: withMark(offered, 'upstream'),
      review: cluster.sourceHunks.length,
      outcome: 'card',
      proposal: resolved.blocks,
    };
  };

  const fresh = (blocks) => blocks.map(({ hash }) => record(hash, hash, version));
  const cards = new Map();
  const reports = { kept: [], unmarkable: [] };
  const clusterRecords = (resolved, { start, end }, tagged) => {
    const segment = records.segment(start, end);
    const trailing = records.trailing(start, end);
    const { outcome } = resolved;
    const reported = resolved.kept ? 'kept' : outcome;
    if (reported === 'kept' || reported === 'unmarkable') {
      reports[reported].push({
        records: records.interior(start, end).map(bare),
        upstream: toHashes(resolved.upstream),
      });
    }
    if (outcome === 'apply' || outcome === 'converge') return [...fresh(resolved.blocks), ...trailing];
    if (outcome === 'skip') return [...keptRecords(resolved.upstream, resolved.blocks, version), ...trailing];
    if (outcome === 'inserts') return fresh(resolved.upstream);
    if (outcome === 'besideKept') {
      return resolved.interleave(segment, (entry) => [{ block: entry }])
        .map(({ block, inserted }) => (inserted ? record(block.hash, block.hash, version) : block));
    }
    if (outcome === 'cleared') {
      return [...fresh(resolved.blocks),
        ...trailing.filter((entry) => !resolved.groups.includes(entry.group))];
    }
    if (outcome === 'refresh') {
      const { group } = resolved;
      cards.set(group, {
        span: untagged(segment, group), proposal: toHashes(resolved.proposal), version,
      });
      return [{ group, refreshed: true }, ...othersTagged(segment, [group])];
    }
    if (outcome === 'split') {
      const done = new Set();
      return segment.flatMap((entry) => {
        const part = resolved.parts.find(({ group }) => group === entry.group);
        if (!part) return [entry];
        if (done.has(part.group)) return [];
        done.add(part.group);
        const own = segment.filter(({ group }) => group === part.group);
        if (part.outcome === 'cleared') return fresh(part.blocks);
        if (part.outcome !== 'refresh') return own;
        cards.set(part.group, {
          span: untagged(own, part.group), proposal: toHashes(part.proposal), version,
        });
        return [{ group: part.group, refreshed: true }];
      });
    }
    if (outcome === 'card') {
      const keys = [...new Set(tagged.filter(({ mark }) => mark).map(({ group }) => group))];
      const ranges = keys.map((key) => tagged.find(({ group }) => group === key).baseRange);
      const split = keys.length > 1 && ranges.every(([from, to]) => from < to);
      const spans = keys.map((_, idx) => (split ? records.segment(...ranges[idx]) : []));
      const covered = new Set(spans.flat());
      spans[0] = [...segment.filter((entry) => !covered.has(entry)), ...spans[0]];
      keys.forEach((key, idx) => cards.set(key, {
        span: untagged(spans[idx]),
        proposal: idx ? [] : toHashes(resolved.proposal),
        version,
      }));
      return [...keys.map((key) => ({ card: key })), ...othersTagged(segment)];
    }
    return segment;
  };

  const blocks = [];
  const out = [...records.leading()];
  const anchors = (from, to) => {
    for (let idx = from; idx < to; idx += 1) out.push(...records.segment(idx, idx + 1));
  };
  const add = (acc, resolved) => ({
    skipped: acc.skipped + (resolved.skipped || 0),
    review: acc.review + (resolved.review || 0),
    removedUpstream: acc.removedUpstream + (resolved.removedUpstream || 0),
  });
  const end = clusters.reduce((acc, cluster, group) => {
    blocks.push(...destRange({
      start: acc.pos, end: cluster.start, hunks: [], dest, toDest: context.toDest,
    }));
    anchors(acc.pos, cluster.start);
    const resolved = resolve(cluster, group, blocks.length);
    const extra = {
      ...(resolved.removed ? { removed: true } : {}),
      ...(resolved.reason ? { reason: resolved.reason } : {}),
    };
    const groups = sectionGroups({
      blocks: resolved.blocks, cluster, group, isBaseBreak: context.isBaseBreak,
    });
    const tagged = resolved.blocks
      .map((entry, idx) => (entry.mark ? { ...entry, ...groups[idx], ...extra } : entry));
    blocks.push(...tagged);
    out.push(...clusterRecords(resolved, cluster, tagged));
    return { pos: cluster.end, ...add(acc, resolved) };
  }, {
    pos: 0, skipped: 0, review: 0, removedUpstream: 0,
  });
  blocks.push(...destRange({
    start: end.pos, end: base.length, hunks: [], dest, toDest: context.toDest,
  }));
  anchors(end.pos, base.length);
  const keepAsIs = hasEmptySection(dest) || hasEmptySection(source);
  const result = keepAsIs ? blocks : tidySections(blocks);
  const { swaps, swapsAsBase } = reverted ? keptSwaps({
    ours: asBase({ blocks: result, base, hunks: [...destDiff.hunks, ...sourceDiff.hunks] }),
    theirs: asBase({ blocks: source, base, hunks: sourceDiff.hunks }),
    upstream: source,
    base,
    next: toHashes(merged),
  }) : { swaps: [], swapsAsBase: [] };
  return {
    blocks: result,
    records: out,
    cards,
    keptLocal: reports.kept,
    unmarkable: reports.unmarkable,
    skipped: end.skipped,
    review: end.review,
    removedUpstream: end.removedUpstream,
    reordered: swapsAsBase.length > 0,
    swaps,
    swapsAsBase,
    baseline: toHashes(merged),
    applied,
  };
}

const markedHashes = (blocks) => countHashes(blocks.map(({ hash, mark }) => `${mark}:${hash}`));

const sameBlocks = (one, other) => {
  const counts = markedHashes(one);
  const others = markedHashes(other);
  return counts.size === others.size
    && [...counts].every(([hash, count]) => others.get(hash) === count);
};

// Applied moves may only change the order: same blocks and sections, no more unresolved changes,
// and no moved block lands on the other side of content only the page has.
const keepsApplied = ({ tried, plain, pageOnly }) => {
  const pageOnlyBefore = (blocks, hash) => blocks
    .slice(0, blocks.findIndex((block) => block.hash === hash))
    .filter((block) => pageOnly.has(block.hash))
    .map((block) => block.hash)
    .join();
  return sameBlocks(tried.blocks, plain.blocks)
    && ['skipped', 'review', 'removedUpstream'].every((key) => tried[key] === plain[key])
    && ['keptLocal', 'unmarkable'].every((key) => tried[key].length === plain[key].length)
    && tried.applied.every((hash) => pageOnlyBefore(tried.blocks, hash)
      === pageOnlyBefore(plain.blocks, hash));
};

/**
 * @param {Object} params
 * @param {Object[]} [params.records] the sync state records, open groups expanded to their span
 * @param {String[]} [params.base] ordered block hashes at the last rollout, without records
 * @param {{ hash: String }[]} params.source current upstream blocks
 * @param {{ hash: String }[]} params.dest current destination blocks
 * @param {String} [params.conflictPolicy] `keep-local` (default) or `review`, see README.md
 * @returns {{ blocks: Object[], records: Object[], cards: Map, keptLocal: Object[],
 *   unmarkable: Object[], skipped: Number, review: Number, removedUpstream: Number,
 *   reordered: Boolean, baseline: String[],
 *   swaps: String[], swapsAsBase: String[] }} `records` in page order: plain records, `{ card }`
 *   for new groups, `{ group, refreshed }` for refreshed ones, and records tagged with open groups.
 *   Fields and conflict rows: docs/rollout-smart-overwrite.md
 */
export default function threeWayMerge({
  base: hashes = [], records = hashes.map((hash) => record(hash)), source, dest,
  fixed = new Set(), mergeList = null, keptPolicy = 'skip',
  conflictPolicy = CONFLICT_POLICY.keepLocal, version = '', pending = {}, refresh = null,
  withdraw = null, splitGroups = null,
}) {
  const base = records.filter((entry) => entry.base).map((entry) => entry.base);
  const baseKey = base.join();
  const upstream = toHashes(source);
  const clean = (blocks, kept) => ({
    blocks,
    records: kept ?? source.map(({ hash }) => record(hash, hash, version)),
    cards: new Map(),
    keptLocal: [],
    unmarkable: [],
    skipped: 0,
    review: 0,
    removedUpstream: 0,
    reordered: false,
    swaps: [],
    swapsAsBase: [],
    baseline: upstream,
  });
  if (upstream.join() === baseKey && !(withdraw && proposesChange(records, pending))) {
    return clean(dest, records);
  }
  if (toHashes(dest).join() === baseKey) return clean(source);
  if (upstream.join() === toHashes(dest).join()) return clean(dest);
  const params = {
    base,
    records,
    source,
    dest,
    fixed,
    mergeList,
    keptPolicy,
    conflictPolicy,
    version,
    pending,
    refresh,
    withdraw,
    splitGroups,
  };
  const tried = mergeBlocks({ ...params, applyMoves: true });
  const plain = tried.applied.length ? mergeBlocks(params) : tried;
  const upstreamHashes = new Set(upstream);
  const pageOnly = new Set(toHashes(pageOnlyBlocks({ base, dest }))
    .filter((hash) => !upstreamHashes.has(hash)));
  const { applied: _, ...result } = keepsApplied({ tried, plain, pageOnly }) ? tried : plain;
  return result;
}

// Legacy rejected upstream units as decided deletions, each in the gap of the records it fits,
// after as many of the gap's records as upstream has units before it there.
export function withDecidedDeletions(records, upstream, rejected, pending = {}) {
  const spanOf = (entry) => (entry.group ? pending[entry.group]?.span ?? [] : [entry]);
  const based = records.flatMap((entry, idx) => spanOf(entry)
    .filter(({ base }) => base).map((spanned) => ({ entry: spanned, idx })));
  const matches = [[-1, -1], ...lcsMatches(based.map(({ entry }) => entry.base), upstream),
    [based.length, upstream.length]];
  const gaps = new Map();
  rejected.forEach((idx) => {
    const [prevBase, prevAt] = matches[matches.findLastIndex(([, at]) => at < idx)];
    const [nextBase] = matches.find(([, at]) => at > idx);
    const anchor = prevBase + Math.min(idx - prevAt - 1, nextBase - prevBase - 1);
    const after = anchor < 0 ? -1 : based[anchor].idx;
    gaps.set(after, [...(gaps.get(after) || []), record(upstream[idx], null)]);
  });
  return [
    ...(gaps.get(-1) || []),
    ...records.flatMap((entry, idx) => [entry, ...(gaps.get(idx) || [])]),
  ];
}
