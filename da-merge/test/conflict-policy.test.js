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
import { v2Merge, adapter } from './resolve-utils.js';
import {
  CHOICE, OUTCOME, SYNC_STATE_KEY, formatSyncState, threeWayMerge,
} from '../src/index.js';

const toBlocks = (str) => (str ? str.split(' ') : [])
  .map((hash) => ({ hash, block: hash.startsWith('|') ? { isSection: true } : {} }));
const toRecords = (str) => str.split(' ').map((token) => {
  const [base, memo = base] = token.split(':').map((side) => (side === '-' ? null : side));
  return { base, memo, version: '' };
});
const fromRecords = (records) => records.map(({ base, memo, card }) => {
  if (card !== undefined) return '#';
  return base === memo ? base : `${base ?? '-'}:${memo ?? '-'}`;
}).join(' ');

describe('conflictPolicy keep-local (threeWayMerge)', () => {
  const report = (input, options = {}) => {
    const {
      blocks, records, skipped, review, removedUpstream, unmarkable, keptLocal,
    } = threeWayMerge({
      ...(input.records ? { records: toRecords(input.records) } : { base: input.base.split(' ') }),
      source: toBlocks(input.source),
      dest: toBlocks(input.dest),
      ...options,
    });
    return {
      result: blocks.map(({ hash, mark }) => (mark ? `${hash}[${mark}]` : hash)).join(' '),
      records: fromRecords(records),
      skipped,
      review,
      removedUpstream,
      unmarkable: unmarkable.length,
      keptLocal: keptLocal.length,
    };
  };
  const expected = (result, records, {
    skipped = 0, review = 0, removedUpstream = 0, unmarkable = 0,
  } = {}) => ({
    result, records, skipped, review, removedUpstream, unmarkable, keptLocal: 0,
  });

  const rows = [
    ['1: keeps the page when both edited the same block', { base: 'A B C', source: 'A G C', dest: 'A L C' },
      expected('A L C', 'A G:L C', { skipped: 1 })],
    ['2: keeps a deletion of a block upstream edited', { base: 'A B C', source: 'A B2 C', dest: 'A C' },
      expected('A C', 'A B2:- C', { skipped: 1 })],
    ['3: keeps an edited block upstream deleted and reports it', { base: 'A B C', source: 'A C', dest: 'A L C' },
      expected('A L C', 'A -:L C', { skipped: 1, removedUpstream: 1 })],
    ['4: marks the local copy when upstream moved and edited a block the page edited',
      { base: 'A X B C', source: 'A B C X2', dest: 'A Xl B C' },
      expected('A Xl[local] B C X2', 'A # B C X2', { review: 1 })],
    ['5: marks the local copy when upstream removed one of two identical blocks',
      { base: 'A B B C', source: 'A B C', dest: 'A B Bl C' },
      expected('A B Bl[local] C', 'A B # C', { review: 1 })],
    ['6: offers upstream beside the page when its change covers more than the page changed',
      { base: 'A B C', source: 'A2 Y B C', dest: 'L B C' },
      expected('A2[upstream] Y[upstream] L[local] B C', '# B C', { review: 1 })],
    ['7: keeps the page without markers when upstream\'s change adds a section break',
      { base: 'A B C', source: 'A | B2 C', dest: 'A Bl C' },
      expected('A Bl C', 'A B C', { unmarkable: 1 })],
    ['7: keeps the page when new upstream blocks would land before its first section',
      { base: '|1 A B |2 C', source: '|1 A Y B |2 C', dest: '|2 C' },
      expected('|2 C', '|1 A B |2 C', { unmarkable: 1 })],
    ['8: keeps the page when both inserted at one spot with a section break',
      { base: 'A B', source: 'A Y | Z B', dest: 'A N B' },
      expected('A N B', 'A B', { unmarkable: 1 })],
  ];

  rows.forEach(([name, input, output]) => {
    it(name, () => {
      expect(report(input)).to.deep.equal(output);
    });
  });

  it('keeps several edited blocks of one conflict and pairs them with upstream by position', () => {
    expect(report({ base: 'A B C D', source: 'A B2 C2 D', dest: 'A L D' }))
      .to.deep.equal(expected('A L D', 'A B2:L C2:- D', { skipped: 2 }));
  });

  it('pairs section breaks only with equal breaks', () => {
    expect(report({ base: 'A |x B', source: 'A |y B2', dest: 'A |z L' }))
      .to.deep.equal(expected('A |z L', 'A |y:- -:|z B2:L', { skipped: 2 }));
  });

  it('keeps a unit kept against upstream silently and moves its base, whatever keptPolicy', () => {
    ['skip', 'mark'].forEach((keptPolicy) => {
      expect(report({ records: 'A2:L B', source: 'A3 B', dest: 'L B' }, { keptPolicy }))
        .to.deep.equal(expected('L B', 'A3:L B', { skipped: 1 }));
    });
  });

  it('keeps a decided deletion decided when upstream changes the unit again', () => {
    expect(report({ records: 'A N:- B', source: 'A N2 B', dest: 'A B' }))
      .to.deep.equal(expected('A B', 'A N2:- B', { skipped: 1 }));
  });

  it('applies an upstream insert beside a kept unit and keeps the unit', () => {
    expect(report({ records: 'A:L N:- M:- B', source: 'A2 N X M B', dest: 'L B' }))
      .to.deep.equal(expected('L X B', 'A2:L N:- X M:- B', { skipped: 1 }));
  });

  it('reports nothing on the next rollout while upstream stays the same', () => {
    const source = toBlocks('A G C');
    const first = threeWayMerge({ base: ['A', 'B', 'C'], source, dest: toBlocks('A L C') });
    const second = threeWayMerge({ records: first.records, source, dest: first.blocks });
    expect(second.skipped).to.equal(0);
    expect(fromRecords(second.records)).to.equal('A G:L C');
    const third = threeWayMerge({ records: second.records, source: toBlocks('A G2 C'), dest: second.blocks });
    expect(third.blocks.map(({ hash }) => hash).join(' ')).to.equal('A L C');
    expect(third.skipped).to.equal(1);
    expect(third.keptLocal).to.deep.equal([]);
    expect(fromRecords(third.records)).to.equal('A G2:L C');
  });

  it('keeps cards and reports with conflictPolicy review', () => {
    expect(report({ base: 'A B C', source: 'A G C', dest: 'A L C' }, { conflictPolicy: 'review' }))
      .to.deep.equal(expected('A G[upstream] L[local] C', 'A # C', { review: 1 }));
  });
});

describe('conflictPolicy keep-local (applyCopy)', () => {
  const PATH = '/org/site/page.html';
  const hashing = { site: 'site', config: { config: { data: [] } } };
  const page = (main, metadata = '') => `<body><header></header><main>${main}</main>${metadata}<footer></footer></body>`;
  const copy = (options) => v2Merge.applyCopy({ path: PATH, ...hashing, ...options });
  const stateOf = (html) => v2Merge.readSyncState(html, PATH);
  const mainOf = (html) => v2Merge.parse(html).querySelector('main');
  const rec = (base, memo = base, version = '') => ({ base, memo, version: base ? version : '' });
  const BASE = '<div><p>A</p><p>B</p><p>C</p></div>';
  const H = {};
  before(async () => {
    const doc = v2Merge.parse(adapter.canonicalize(page('<div><p>A</p><p>A2</p><p>A3</p><p>A local</p><p>B</p><p>C</p></div>')));
    [H.S, H.A, H.A2, H.A3, H['A local'], H.B, H.C] = await v2Merge.getBlockHashes({ doc, ...hashing });
  });
  const inSync = async () => (await copy({ source: page(BASE), target: page(BASE), sourceVersion: 'v1' })).html;
  const edited = async (from, to) => (await inSync()).replace(from, to);

  const expectKept = (result, text) => {
    expect(result.report.outcome).to.equal(OUTCOME.written);
    expect(result.report.groups).to.deep.equal([]);
    expect(result.report.keptLocal).to.deep.equal([]);
    expect(result.report.unmarkable).to.deep.equal([]);
    expect(result.html).to.not.include('da-diff');
    expect(mainOf(result.html).textContent).to.equal(text);
  };
  const expectQuiet = async (source, target) => {
    const again = await copy({ source, target, sourceVersion: 'v2' });
    expect(again.html).to.equal(null);
    expect(again.report.outcome).to.equal(OUTCOME.unchanged);
    expect(again.report.counts.skipped).to.equal(0);
  };

  it('row 1: keeps the page, counts it skipped, and does not report it again', async () => {
    const source = page('<div><p>A2</p><p>B</p><p>C</p></div>');
    const result = await copy({ source, target: await edited('<p>A</p>', '<p>A local</p>'), sourceVersion: 'v2' });
    expectKept(result, 'A localBC');
    expect(result.report.counts.skipped).to.equal(1);
    expect(result.report.removedUpstream).to.equal(0);
    expect(stateOf(result.html).records[1]).to.deep.equal(rec(H.A2, H['A local'], 'v2'));
    await expectQuiet(source, result.html);
  });

  it('row 1: keeps the page silently when upstream changes the skipped unit again', async () => {
    const result = await copy({ source: page('<div><p>A2</p><p>B</p><p>C</p></div>'), target: await edited('<p>A</p>', '<p>A local</p>'), sourceVersion: 'v2' });
    const next = await copy({ source: page('<div><p>A3</p><p>B</p><p>C</p></div>'), target: result.html, sourceVersion: 'v3' });
    expectKept(next, 'A localBC');
    expect(next.report.counts.skipped).to.equal(1);
    expect(stateOf(next.html).records[1]).to.deep.equal(rec(H.A3, H['A local'], 'v3'));
  });

  it('row 2: keeps a deleted block deleted when upstream edits it', async () => {
    const source = page('<div><p>A2</p><p>B</p><p>C</p></div>');
    const result = await copy({ source, target: await edited('<p>A</p>', ''), sourceVersion: 'v2' });
    expectKept(result, 'BC');
    expect(result.report.counts.skipped).to.equal(1);
    expect(stateOf(result.html).records[1]).to.deep.equal(rec(H.A2, null, 'v2'));
    await expectQuiet(source, result.html);
  });

  it('row 3: keeps an edited block upstream deleted and reports removedUpstream', async () => {
    const source = page('<div><p>B</p><p>C</p></div>');
    const result = await copy({ source, target: await edited('<p>A</p>', '<p>A local</p>'), sourceVersion: 'v2' });
    expectKept(result, 'A localBC');
    expect(result.report.counts.skipped).to.equal(1);
    expect(result.report.removedUpstream).to.equal(1);
    expect(stateOf(result.html).records[1]).to.deep.equal(rec(null, H['A local']));
    await expectQuiet(source, result.html);
  });

  it('row 6: marks a card and needs review', async () => {
    const source = page('<div><p>A2</p><p>A3</p><p>B</p><p>C</p></div>');
    const result = await copy({ source, target: await edited('<p>A</p>', '<p>A local</p>'), sourceVersion: 'v2' });
    expect(result.report.outcome).to.equal(OUTCOME.needsReview);
    expect(result.report.counts.needsReview).to.equal(1);
    expect(result.report.counts.skipped).to.equal(0);
  });

  it('rows 7–8: keeps the page without markers and needs review on every rollout', async () => {
    const source = page('<div><p>A</p></div><div><p>B2</p><p>C</p></div>');
    const result = await copy({ source, target: await edited('<p>B</p>', '<p>B local</p>'), sourceVersion: 'v2' });
    expect(result.report.outcome).to.equal(OUTCOME.needsReview);
    expect(result.report.unmarkable).to.have.length(1);
    expect(result.report.counts.skipped).to.equal(0);
    const saved = result.html ?? (await edited('<p>B</p>', '<p>B local</p>'));
    expect(saved).to.not.include('da-diff');
    const again = await copy({ source, target: saved, sourceVersion: 'v2' });
    expect(again.report.outcome).to.equal(OUTCOME.needsReview);
  });

  it('keeps a unit preserved in a card silently when upstream changes it again', async () => {
    const card = await copy({
      source: page('<div><p>A2</p><p>B</p><p>C</p></div>'), target: await edited('<p>A</p>', '<p>A local</p>'), sourceVersion: 'v2', conflictPolicy: 'review',
    });
    const resolved = v2Merge.resolveHtml(card.html, 'g1', CHOICE.mine, hashing);
    const preserved = v2Merge.commitReviewHtml(resolved, hashing).html;
    expect(stateOf(preserved).records[1]).to.deep.equal(rec(H.A2, H['A local'], 'v2'));
    const source = page('<div><p>A3</p><p>B</p><p>C</p></div>');
    const result = await copy({ source, target: preserved, sourceVersion: 'v3' });
    expectKept(result, 'A localBC');
    expect(result.report.counts.skipped).to.equal(1);
    expect(stateOf(result.html).records[1]).to.deep.equal(rec(H.A3, H['A local'], 'v3'));
    const again = await copy({ source, target: result.html, sourceVersion: 'v3' });
    expect(again.html).to.equal(null);
    expect(again.report.outcome).to.equal(OUTCOME.unchanged);
  });

  it('marks a card for the same conflict with conflictPolicy review', async () => {
    const result = await copy({
      source: page('<div><p>A2</p><p>B</p><p>C</p></div>'), target: await edited('<p>A</p>', '<p>A local</p>'), sourceVersion: 'v2', conflictPolicy: 'review',
    });
    expect(result.report.outcome).to.equal(OUTCOME.needsReview);
    expect(result.report.counts.skipped).to.equal(0);
  });

  it('rejects an unknown conflict policy', async () => {
    const target = page(BASE, `<div class="da-metadata"><div><div>${SYNC_STATE_KEY}</div><div>${formatSyncState({ path: PATH, records: [], pending: {} })}</div></div></div>`);
    let error;
    try {
      await copy({ source: page(BASE), target, conflictPolicy: 'other' });
    } catch (e) {
      error = e;
    }
    expect(error).to.be.instanceOf(TypeError);
  });
});
