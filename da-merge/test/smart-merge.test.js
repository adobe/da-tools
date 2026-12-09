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
import { expect } from './test-utils.js';
import { threeWayMerge as mergeWith } from '../src/index.js';

const threeWayMerge = (params) => mergeWith({ conflictPolicy: 'review', ...params });

const toBlocks = (str) => (str ? str.split(' ') : [])
  .map((hash) => ({ hash, block: hash.startsWith('|') ? { isSection: true } : {} }));
// Records as tokens: `A` inherited, `A:L` kept against upstream, `A:-` a decided deletion.
const toRecords = (str) => (str ? str.split(' ') : []).map((token) => {
  const [base, memo = base] = token.split(':').map((side) => (side === '-' ? null : side));
  return { base, memo, version: '' };
});
const fromRecords = (records) => records.map(({ base, memo, card }) => {
  if (card !== undefined) return '#';
  return base === memo ? base : `${base ?? '-'}:${memo ?? '-'}`;
}).join(' ');
const run = ({
  base, source, dest, records,
}) => {
  const { blocks, unmarkable } = threeWayMerge({
    ...(records ? { records: toRecords(records) } : { base: base ? base.split(' ') : [] }),
    source: toBlocks(source),
    dest: toBlocks(dest),
  });
  return { result: blocks.map(({ hash }) => hash).join(' '), unmarkable: unmarkable.length };
};

describe('threeWayMerge', () => {
  const cases = [
    ['applies upstream when the destination is unchanged', 'A B C', 'A X C D', 'A B C', 'A X C D', 0],
    ['keeps the destination when upstream is unchanged', 'A B C', 'A B C', 'L B', 'L B', 0],
    ['keeps identical changes without skips', 'A B C', 'A X C', 'A X C', 'A X C', 0],
    ['applies an upstream edit next to a local edit', 'A B C', 'A B2 C', 'L B C', 'L B2 C', 0],
    ['offers upstream beside the local version when both edited a block', 'A B C', 'A G C', 'A L C', 'A G L C', 0],
    ['applies an upstream insert next to a localized block', 'A B C', 'A X B C', 'A L C', 'A X L C', 0],
    ['keeps both inserts at the same spot', 'A C', 'A X C', 'A Y C', 'A Y X C', 0],
    ['does not duplicate an insert the destination already has', 'A C', 'A X C', 'A X Y C', 'A X Y C', 0],
    ['applies a new duplicate of a localized block', 'A B C', 'A A B C', 'L B C', 'L A B C', 0],
    ['keeps a local deletion when upstream is unchanged', 'A B C', 'A B C', 'A C', 'A C', 0],
    ['offers an upstream edit of a block the page deleted', 'A B C', 'A B2 C', 'A C', 'A B2 C', 0],
    ['applies an upstream deletion of an unchanged block', 'A B C', 'A C', 'A B C', 'A C', 0],
    ['keeps a local edit of a block upstream deleted', 'A B C', 'A C', 'A L C', 'A L C', 0],
    ['merges against an empty base', '', 'N', 'L', 'L N', 0],
    ['keeps a destination emptied on purpose', 'A B', 'A B', '', '', 0],
    ['applies in-place upstream edits around a conflict', 'A B C', 'A2 B2 C', 'L B C', 'A2 L B2 C', 0],
    ['applies a new copy alongside a move both sides made', 'A B C', 'B A C A', 'B A C', 'B A C A', 0],
    ['keeps sections both sides added at the same spot', 'A', 'A | G', 'A | L', 'A | L | G', 0],
    ['does not duplicate a section both sides added', 'A', 'A | X', 'A | X | L', 'A | X | L', 0],
    ['keeps repeated sections upstream added', 'A', 'A | X | X', 'A | X', 'A | X | X', 0],
    ['keeps sections both sides prepended apart', '| A', '| G | A', '| L | A', '| L | G | A', 0],
    ['keeps sections both sides inserted between sections apart', '| A | B', '| A | G | B', '| A | L | B', '| A | L | G | B', 0],
    ['ignores an upstream section swap while the destination has edits', 'A | B', 'B | A', 'L | B', 'L | B', 0],
    ['applies an upstream move of a block the destination left in place', 'A B C D', 'B A C D', 'A B C L', 'B A C L', 0],
    ['keeps the destination order when upstream moved a block it edited', 'A B C', 'C A B', 'A B L', 'A B L', 0],
    ['applies upstream moves when the destination is unchanged', 'A B C', 'B A C', 'A B C', 'B A C', 0],
    ['keeps a local reorder and applies an upstream edit', 'A B C', 'A B2 C', 'B A C', 'B2 A C', 0],
    ['keeps edits with their section when upstream reorders sections', '| A MA | B MB', '| B MB2 | A MA', '| AL MA | B MB', '| AL MA | B MB2', 0],
    ['keeps a new copy of a section upstream prepended', '| A | B', '| B | A | B', '| L | B', '| B | L | B', 0],
    ['does not swap sections that only share blocks', '| A X | A Y', '| A Y | A Z', '| L X | A Y', '| L Y | A Z', 0],
  ];

  cases.forEach(([name, base, source, dest, expected, unmarkable]) => {
    it(name, () => {
      expect(run({ base, source, dest })).to.deep.equal({ result: expected, unmarkable });
    });
  });

  // Decided records: a decided deletion stays out, a kept unit stays, other upstream changes apply.
  const recordCases = [
    ['keeps a decided deletion out', 'A N:- C', 'A N C', 'A C', 'A C'],
    ['keeps a decided deletion out when both sides insert next to it', 'A N:- C', 'A N Y C', 'A Z C',
      'A Z Y C'],
    ['applies upstream edits next to a decided deletion', 'A N:- B', 'A2 N B', 'A B', 'A2 B'],
    ['keeps a unit kept against upstream', 'A2:L B', 'A2 B2', 'L B', 'L B2'],
    ['keeps a local-only unit', 'A -:L B', 'A B2', 'A L B', 'A L B2'],
    ['applies an upstream insert next to a local-only unit', 'A -:L B', 'A X B', 'A L B', 'A L X B'],
  ];

  recordCases.forEach(([name, records, source, dest, expected]) => {
    it(name, () => {
      expect(run({ records, source, dest })).to.deep.equal({ result: expected, unmarkable: 0 });
    });
  });

  // An upstream insert inside a range kept against upstream applies; the decided records stay.
  const insertCases = [
    ['applies an upstream insert between two decided deletions', 'A U:- G:- C', 'A U W G C', 'A C',
      'A W C', 'A U:- W G:- C', 0],
    ['applies an upstream insert next to a unit kept against upstream', 'A:L N:- B', 'A X N B', 'L B',
      'L X B', 'A:L X N:- B', 0],
    ['applies an upstream insert and reports a change to a kept unit beside it', 'A:L N:- M:- B',
      'A2 N X M B', 'L B', 'L X B', 'A:L N:- X M:- B', 1],
    ['keeps and reports an insert it cannot tell apart from a change to a kept unit', 'A:L N:- M:- B',
      'A2 X N M B', 'L B', 'L B', 'A:L N:- M:- B', 1],
  ];

  insertCases.forEach(([name, records, source, dest, expected, recorded, kept]) => {
    it(name, () => {
      const { blocks, records: next, keptLocal } = threeWayMerge({
        records: toRecords(records), source: toBlocks(source), dest: toBlocks(dest),
      });
      expect(blocks.map(({ hash }) => hash).join(' ')).to.equal(expected);
      expect(fromRecords(next)).to.equal(recorded);
      expect(keptLocal).to.have.length(kept);
    });
  });

  it('reports what upstream has now for a kept change beside an applied insert', () => {
    const { keptLocal } = threeWayMerge({
      records: toRecords('A:L N:- M:- B'), source: toBlocks('A2 N X M B'), dest: toBlocks('L B'),
    });
    expect(keptLocal).to.deep.equal([{
      records: toRecords('A:L N:- M:-'), upstream: ['A2', 'N', 'X', 'M'],
    }]);
  });

  it('applies an upstream insert inside a kept range with keptPolicy mark', () => {
    const { blocks, review } = threeWayMerge({
      records: toRecords('A U:- G:- C'), source: toBlocks('A U W G C'), dest: toBlocks('A C'), keptPolicy: 'mark',
    });
    expect(blocks.map(({ hash }) => hash).join(' ')).to.equal('A W C');
    expect(review).to.equal(0);
  });

  const sectioned = (str) => str.split(' ')
    .map((hash) => ({ hash, block: hash.startsWith('S') ? { isSection: true } : {} }));
  const hashesOf = (list) => list.map(({ hash }) => hash).join(' ');

  it('records exactly what a page without local changes now has', () => {
    const { blocks, records } = threeWayMerge({
      base: ['B', 'Sx', 'A'], source: sectioned('R Sx B'), dest: sectioned('B Sx A'),
    });
    expect(fromRecords(records)).to.equal(hashesOf(blocks));
  });

  it('keeps the records of local edits and records applied changes', () => {
    const { records } = threeWayMerge({
      records: toRecords('A B C'), source: toBlocks('A B2 C D'), dest: toBlocks('L B C'),
    });
    expect(fromRecords(records)).to.equal('A B2 C D');
  });

  it('records the merged upstream order so later upstream edits still apply', () => {
    const first = threeWayMerge({ base: ['A', 'B', 'C', 'D'], source: toBlocks('B C D A'), dest: toBlocks('L B C D') });
    expect(fromRecords(first.records)).to.equal('A B C D');
    const second = threeWayMerge({ records: first.records, source: toBlocks('B2 C D A'), dest: first.blocks });
    expect(second.blocks.map(({ hash }) => hash).join(' ')).to.equal('L B2 C D');
    expect(second.unmarkable).to.deep.equal([]);
  });

  it('keeps local content in its section on rollouts after tidying away an upstream section', () => {
    const start = { base: ['S1', 'Hero', 'Promo'], source: sectioned('S1 Hero S2 Promo') };
    const first = threeWayMerge({ ...start, dest: sectioned('S1 Hero') });
    expect(hashesOf(first.blocks)).to.equal('S1 Hero');
    const unchanged = threeWayMerge({
      records: first.records, source: start.source, dest: sectioned('S1 Hero Local'),
    });
    expect(hashesOf(unchanged.blocks)).to.equal('S1 Hero Local');
    const ownBreak = threeWayMerge({ ...start, dest: sectioned('S1 Hero S2 Local') });
    const later = threeWayMerge({
      records: ownBreak.records, source: sectioned('S1 Hero S2 Banner Promo'), dest: ownBreak.blocks,
    });
    expect(hashesOf(later.blocks)).to.equal('S1 Hero S2 Banner Local');
  });

  it('never duplicates a localized block that upstream moved', () => {
    const { result } = run({ base: 'A B C', source: 'B A C', dest: 'L B C' });
    expect(result.split(' ').sort()).to.deep.equal(['B', 'C', 'L']);
  });
});

// Conflict cases: docs/rollout-smart-overwrite.md. Marked blocks show as hash[local|upstream].
describe('threeWayMerge conflict reporting', () => {
  const report = ({ base, source, dest }) => {
    const {
      blocks, unmarkable, review, removedUpstream, reordered,
    } = threeWayMerge({ base: base.split(' '), source: toBlocks(source), dest: toBlocks(dest) });
    const result = blocks.map(({ hash, mark }) => (mark ? `${hash}[${mark}]` : hash)).join(' ');
    return {
      result, unmarkable: unmarkable.length, review, removedUpstream, reordered,
    };
  };
  const counts = (unmarkable, review, removedUpstream = 0, reordered = false) => ({
    unmarkable, review, removedUpstream, reordered,
  });

  const cases = [
    ['marks both sides when both edited a block', 'A B C', 'A G C', 'A L C', 'A G[upstream] L[local] C', counts(0, 1)],
    ['offers an upstream edit of a block the page deleted', 'A B C', 'A B2 C', 'A C', 'A B2[upstream] C', counts(0, 1)],
    ['marks the local block and reports when upstream deleted a block the page edited', 'A B C', 'A C', 'A L C', 'A L[local] C', counts(0, 1, 1)],
    ['marks a removed edited block when upstream also edits another block', 'A B C D', 'A C D2', 'A L C D', 'A L[local] C D2', counts(0, 1, 1)],
    ['marks the local copy and applies the insert when upstream moved and edited a block the page edited', 'A X B C', 'A B C X2', 'A Xl B C', 'A Xl[local] B C X2', counts(0, 1, 1)],
    ['marks the local copy when upstream removed one of two identical blocks', 'A B B C', 'A B C', 'A B Bl C', 'A B Bl[local] C', counts(0, 1, 1)],
    ['offers upstream beside the page when its change covers more than the page changed', 'A B C', 'A2 Y B C', 'L B C', 'A2[upstream] Y[upstream] L[local] B C', counts(0, 1)],
    ['offers only new upstream blocks when the page deleted the rest of the change', '| H A B', '| H A Y B', '| H', '| H Y[upstream]', counts(0, 1)],
    ['offers upstream additions to sections the page removed beside the page\'s block', 'A | | B', 'A | Y Z | B', 'A Bl', 'A Y[upstream] Z[upstream] Bl[local]', counts(0, 1)],
    ['offers an upstream addition at the end of a section the page removed', '|1 A |2 B |3 C', '|1 A |2 B N |3 C', '|1 A |3 C', '|1 A N[upstream] |3 C', counts(0, 1)],
    ['offers an upstream addition to the last section when the page removed it', '|1 A |2', '|1 A |2 N', '|1 A', '|1 A N[upstream]', counts(0, 1)],
    ['offers an upstream addition inside a section the page removed', '|1 A |2 B C |3 D', '|1 A |2 B N C |3 D', '|1 A |3 D', '|1 A N[upstream] |3 D', counts(0, 1)],
    ['marks the page\'s blocks when upstream deleted a section the page edited', '|1 A |2 B C', '|1 A', '|1 A |2 Bl C', '|1 A |2 Bl[local] C[local]', counts(0, 1, 1)],
    ['marks the page\'s blocks when upstream deleted a middle section the page edited', '| A | B C | D', '| A | D', '| A | Bl C | D', '| A | Bl[local] C[local] | D', counts(0, 1, 1)],
    ['keeps the page when new upstream blocks would land before its first section', '|1 A B |2 C', '|1 A Y B |2 C', '|2 C', '|2 C', counts(1, 0)],
    ['skips without markers when upstream\'s change adds a section break', 'A B C', 'A | B2 C', 'A Bl C', 'A Bl C', counts(1, 0)],
    ['skips without markers when upstream\'s change removes a section break', 'A | B C', 'A B2 C', 'A | Bl C', 'A | Bl C', counts(1, 0)],
    ['applies an upstream addition after a removed block that kept its section', 'A B C', 'A B N C', 'A C', 'A N C', counts(0, 0)],
    ['applies an upstream addition before a block the page kept from a removed section', '|1 A |2 B C', '|1 A |2 B N C', '|1 A C', '|1 A N C', counts(0, 0)],
    ['applies an upstream addition after a section the page replaced', '|1 A |2 B', '|1 A |2 B N', '|1 A |3 X Y', '|1 A |3 X Y N', counts(0, 0)],
    ['applies an upstream addition after a block the page removed at the end of a section', '|1 A B |2 C', '|1 A B N |2 C', '|1 A |2 C', '|1 A N |2 C', counts(0, 0)],
    ['applies an upstream new section after a section the page removed', '|1 A |2 B', '|1 A |2 B |3 N', '|1 A', '|1 A |3 N', counts(0, 0)],
    ['skips both sides inserting at one spot with a section break', 'A B', 'A Y | Z B', 'A N B', 'A N B', counts(1, 0)],
    ['applies a move of a block the page left in place without reporting it', 'A B C', 'C A B', 'A Bl C', 'C A Bl', counts(0, 0)],
    ['reports a reorder it could not apply to an edited block', 'A B C', 'C A B', 'A B Cl', 'A B Cl', counts(0, 0, 0, true)],
    ['reports a section reorder it could not apply', '| A | B', '| B | A', '| Al | B', '| Al | B', counts(0, 0, 0, true)],
    ['reports a reorder of distinct sections with repeated content', '|1 A |2 A', '|2 A |1 A', '|1 L |2 A', '|1 L |2 A', counts(0, 0, 0, true)],
    ['reports a reorder of repeated blocks it could not apply', 'A B B C', 'B B A C', 'Al B B C', 'Al B B C', counts(0, 0, 0, true)],
    ['falls back to putting moves back when applying one would change the blocks kept', 'M R I L D', 'R Ls M', 'M R D I L', 'M R D Ls[upstream] I[local] L[local]', counts(0, 1, 0, true)],
    ['keeps and reports a page reorder that conflicts with upstream\'s', 'A B C', 'A C B', 'B A C', 'B A C', counts(0, 0, 0, true)],
    ['does not report a reorder only the page made', 'A B C D', 'A B C D2', 'C A B D', 'C A B D2', counts(0, 0)],
    ['does not report a page reorder when the page already follows upstream\'s', 'A B C D E', 'B A C D E', 'B A C E D', 'B A C E D', counts(0, 0)],
    ['reports an unapplied upstream reorder beside a page reorder', 'A B C D E', 'A C D B E', 'A L C E D', 'A L C E D', counts(0, 0, 0, true)],
    ['keeps and reports a move across a section break only the page has', '|x H A B', '|x H B A', '|x H A |y B', '|x H A |y B', counts(0, 0, 0, true)],
    ['keeps and reports a move across a block only the page has', 'A B C', 'B A C', 'A L B C', 'A L B C', counts(0, 0, 0, true)],
    ['applies a move that stops before a section the page added', '|x H A B', '|x H B A', '|x H A B |y L', '|x H B A |y L', counts(0, 0)],
    ['keeps the page order unlisted when the page moved a block (known limitation)', 'A B C', 'B A C', 'A C B', 'A C B', counts(0, 0)],
    ['keeps and reports a move past a block the page replaced with a section', '|x H A B C D', '|x H B C A D', '|x H A B |y X D', '|x H A B |y X D', counts(0, 0, 0, true)],
    ['keeps and reports a move past a section the page added where upstream removed a block', '|x H A B C D E', '|x H B D A E', '|x H A B C |y X E', '|x H A B |y X E', counts(0, 0, 0, true)],
    ['applies a move after a block the page replaced when it crosses nothing only the page has', '|s A B C D', '|s A D B C', '|s Al X B C D', '|s Al X D B C', counts(0, 0)],
    ['applies a move that lands after a block the page added', 'A B C D', 'A D B C', 'A X B C D', 'A X D B C', counts(0, 0)],
    ['applies a move when the page added a copy of a baseline block', 'A B C D', 'C A B D', 'A B C D B', 'C A B D B', counts(0, 0)],
    ['applies a move when both sides added the same block', 'A B C', 'B X A C', 'A B C X', 'B X A C X', counts(0, 0)],
  ];

  cases.forEach(([name, base, source, dest, result, expected]) => {
    it(name, () => {
      expect(report({ base, source, dest })).to.deep.equal({ result, ...expected });
    });
  });

  it('does not mutate the input blocks when marking', () => {
    const dest = toBlocks('A Xl B C');
    threeWayMerge({ base: ['A', 'X', 'B', 'C'], source: toBlocks('A B C X2'), dest });
    expect(dest.some((entry) => 'mark' in entry)).to.be.false;
  });

  it('keeps the marks of separate conflicts in separate groups', () => {
    const { blocks } = threeWayMerge({
      base: 'A B C D E F'.split(' '), source: toBlocks('A2 Y B C D2 Z E F'), dest: toBlocks('L B C L2 E F'),
    });
    const groups = blocks.filter(({ mark }) => mark).map(({ hash, group }) => `${hash}:${group}`);
    expect(groups).to.deep.equal(['A2:0', 'Y:0', 'L:0', 'D2:1', 'Z:1', 'L2:1']);
  });

  it('keeps the reorder fingerprint when the page adds or removes section breaks', () => {
    const merge = (dest) => threeWayMerge({
      base: '|x A |y B'.split(' '), source: toBlocks('|y B |x A'), dest: toBlocks(dest),
    });
    const first = merge('|x Al |y B');
    expect(first.reordered).to.be.true;
    ['|x Al B', '|x Al |y B |x C', '|x Al |y B |y C'].forEach((dest) => {
      expect(merge(dest).swapsAsBase).to.deep.equal(first.swapsAsBase);
    });
  });

  it('keeps the old records of a card with its proposal, so a preserved card is not offered again', () => {
    const source = toBlocks('A2 Y B C');
    const first = threeWayMerge({ base: ['A', 'B', 'C'], source, dest: toBlocks('L B C') });
    expect(fromRecords(first.records)).to.equal('# B C');
    const [card] = first.cards.values();
    expect(fromRecords(card.span)).to.equal('A');
    expect(card.proposal).to.deep.equal(['A2', 'Y']);
    const preserved = [{ base: 'A2', memo: 'L', version: '' }, { base: 'Y', memo: null, version: '' }];
    const resolved = first.blocks.filter(({ mark }) => mark !== 'upstream');
    const second = threeWayMerge({
      records: [...preserved, ...first.records.slice(1)], source, dest: resolved,
    });
    expect(second.review).to.equal(0);
    expect(second.keptLocal).to.deep.equal([]);
  });
});

['review', 'keep-local'].forEach((conflictPolicy) => describe(`threeWayMerge invariants (seeded random, ${conflictPolicy})`, () => {
  const merge = (params) => mergeWith({ conflictPolicy, ...params });
  const rng = (seed) => {
    let state = seed % 2147483647;
    return () => {
      state = (state * 48271) % 2147483647;
      return (state - 1) / 2147483646;
    };
  };
  const random = rng(20261103);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const fresh = (() => {
    let n = 0;
    return (prefix) => {
      n += 1;
      return `${prefix}${n}`;
    };
  })();

  const moveSection = (out) => {
    const starts = out.map((t, j) => (t === '|' ? j : -1)).filter((j) => j >= 0);
    if (starts.length < 2) return;
    const from = pick(starts);
    const next = out.findIndex((t, j) => j > from && t === '|');
    const section = out.splice(from, (next === -1 ? out.length : next) - from);
    const targets = [...out.map((t, j) => (t === '|' ? j : -1)).filter((j) => j >= 0), out.length];
    out.splice(pick(targets), 0, ...section);
  };
  const mutate = (tokens, prefix) => {
    const out = [...tokens];
    const ops = Math.floor(random() * 4);
    for (let i = 0; i < ops; i += 1) {
      const idx = Math.floor(random() * (out.length + 1));
      const op = pick(['edit', 'delete', 'insert', 'move', 'copy', 'section', 'moveSection']);
      if (op === 'moveSection') moveSection(out);
      if (op === 'edit' && idx < out.length) out[idx] = fresh(prefix);
      if (op === 'delete' && idx < out.length) out.splice(idx, 1);
      if (op === 'insert') out.splice(idx, 0, fresh(prefix));
      if (op === 'section') out.splice(idx, 0, '|');
      if (op === 'move' && out.length > 1) {
        const [moved] = out.splice(Math.floor(random() * out.length), 1);
        out.splice(Math.floor(random() * (out.length + 1)), 0, moved);
      }
      if (op === 'copy' && tokens.length) out.splice(idx, 0, pick(tokens));
    }
    return out;
  };
  const count = (list, token) => list.filter((t) => t === token).length;
  // The page if the author keeps every local version (upstream's offered blocks left out).
  const localKept = (blocks) => blocks.filter(({ mark }) => mark !== 'upstream').map(({ hash }) => hash);
  const opensEmpty = (list) => list
    .some((t, idx) => t === '|' && (idx === list.length - 1 || list[idx + 1] === '|'));
  const expectNoLossOrDuplicates = ({
    base, source, dest, result, label,
  }) => {
    if (opensEmpty(result)) {
      expect(opensEmpty(dest) || opensEmpty(source), `no new empty sections: ${label}`).to.be.true;
    }
    new Set(result).forEach((token) => {
      const addedUpstream = Math.max(0, count(source, token) - count(base, token));
      expect(count(result, token), `no duplicates or resurrected local deletions: ${label}`)
        .to.be.at.most(count(dest, token) + addedUpstream);
    });
    new Set([...base, ...source, ...dest]).forEach((token) => {
      if (token === '|' || ![base, source, dest].every((list) => count(list, token) === 1)) return;
      expect(count(result, token), `unique common content kept: ${label}`).to.equal(1);
    });
  };

  it('holds for 3000 random documents', () => {
    for (let i = 0; i < 3000; i += 1) {
      const base = Array.from({ length: Math.floor(random() * 7) }, () => pick(['A', 'B', 'C', 'D', 'E', '|']));
      const source = mutate(base, 's');
      const dest = mutate(base, 'd');
      const {
        blocks, unmarkable, review, skipped: kept,
      } = merge({ base, source: toBlocks(source.join(' ')), dest: toBlocks(dest.join(' ')) });
      const skipped = unmarkable.length + kept;
      const result = localKept(blocks);
      const label = `base=${base} source=${source} dest=${dest} result=${result} skipped=${skipped}`;
      const same = (a, b) => a.join() === b.join();

      if (same(dest, base)) {
        expect(result, label).to.deep.equal(source);
        expect(skipped, label).to.equal(0);
      }
      if (same(source, base)) expect(result, label).to.deep.equal(dest);
      if (same(source, dest)) expect(result, label).to.deep.equal(dest);
      dest.filter((t) => t !== '|' && !base.includes(t)).forEach((token) => {
        expect(count(result, token), `local content kept: ${label}`).to.equal(count(dest, token));
      });
      expectNoLossOrDuplicates({
        base, source, dest, result, label,
      });
      if (skipped + review === 0) {
        source.filter((t) => t !== '|' && !base.includes(t)).forEach((token) => {
          expect(result, `applied when nothing skipped: ${label}`).to.include(token);
        });
      }
    }
  });

  it('reproduces its result from its own records in 3000 random documents', () => {
    for (let i = 0; i < 3000; i += 1) {
      const base = Array.from({ length: Math.floor(random() * 7) }, () => pick(['A', 'B', 'C', 'D', 'E', '|']));
      const source = toBlocks(mutate(base, 's').join(' '));
      const dest = toBlocks(mutate(base, 'd').join(' '));
      const first = merge({ base, source, dest });
      // eslint-disable-next-line no-continue
      if (first.review) continue;
      const second = merge({ records: first.records, source, dest: first.blocks });
      const label = `base=${base} source=${source.map(({ hash }) => hash)} dest=${dest.map(({ hash }) => hash)}`;
      // A move it put back can apply later, once the base no longer repeats the moved block.
      const content = ({ blocks }) => blocks.map(({ hash }) => hash).sort();
      expect(content(second), label).to.deep.equal(content(first));
      expect(second.review, label).to.equal(0);
      expect(second.skipped, label).to.equal(0);
      expect(second.unmarkable.length, label).to.equal(first.unmarkable.length);
    }
  });

  it('never adds a decided deletion back in 3000 random documents', () => {
    for (let i = 0; i < 3000; i += 1) {
      const base = Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(['A', 'B', 'C', 'D', 'E', '|']));
      const decided = new Set(base.filter((t) => t !== '|' && count(base, t) === 1 && random() < 0.5));
      const records = base.map((t) => ({ base: t, memo: decided.has(t) ? null : t, version: '' }));
      const source = mutate(base, 's');
      const dest = mutate(base.filter((t) => !decided.has(t)), 'd');
      const { blocks } = merge({
        records, source: toBlocks(source.join(' ')), dest: toBlocks(dest.join(' ')),
      });
      const result = localKept(blocks);
      const label = `base=${base} decided=${[...decided]} source=${source} dest=${dest} result=${result}`;
      decided.forEach((token) => {
        expect(count(result, token), label).to.be.at.most(Math.max(0, count(source, token) - 1));
      });
      dest.filter((t) => t.startsWith('d')).forEach((token) => {
        expect(count(result, token), `local content kept: ${label}`).to.equal(count(dest, token));
      });
    }
  });
}));
