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
import { expect, readTestFile, rawMerge } from './test-utils.js';
import { v2Merge, adapter } from './resolve-utils.js';
import {
  CHOICE, OUTCOME, REASON, formatRolloutBase, formatSyncState,
} from '../src/index.js';
import { reviewHash } from '../src/utils/block-hash.js';

const PATH = '/org/site/page.html';
const SNAPSHOT = '/org/site/.snapshots/s1/page.html';
const site = 'site';
const config = { config: { data: [] } };
const hashing = { site, config };

const F = await readTestFile('./fixtures/migration/page.html');
const edit = (...pairs) => pairs.reduce((html, [from, to]) => html.replace(from, to), F);

const page = (main, rows = []) => `<body><header></header><main>${main}</main>${rows.length
  ? `<div class="da-metadata">${rows.map(([key, value]) => `<div><div>${key}</div><div>${value}</div></div>`).join('')}</div>`
  : ''}<footer></footer></body>`;

const canonical = (main) => v2Merge.parse(adapter.canonicalize(page(main)));
const blocksOf = (main) => v2Merge.getBlockHashes({ doc: canonical(main), ...hashing });
const reviewOf = (main) => v2Merge.getReviewHashes({ doc: canonical(main), ...hashing });
const unitOf = async (html) => (await blocksOf(`<div>${html}</div>`))[1];
const reviewUnit = async (html) => (await reviewOf(`<div>${html}</div>`))[1];

const rowsOf = (html) => [...v2Merge.parse(html).querySelectorAll('body > .da-metadata > div')]
  .map(({ children: [key, value] }) => [key.textContent.trim(), value.textContent.trim()]);
const stateRow = (records, pending = {}, key = 'syncstate') => [key, formatSyncState({ path: PATH, records, pending })];
const stateOf = (html) => v2Merge.readSyncState(html, PATH);
const paragraphs = (html) => [...v2Merge.parse(html).querySelectorAll('main > div > p')]
  .map((el) => el.textContent.trim());
const groupsOf = (html) => v2Merge.diffSummary(html).groups;

const rec = (base, memo = base, version = '') => ({ base, memo, version: base ? version : '' });
const copy = (options) => v2Merge.applyCopy({
  path: PATH, ...hashing, conflictPolicy: 'review', ...options,
});
const smart = (source, target, options = {}) => copy({
  source: page(source), target, behavior: 'smart-overwrite', sourceVersion: 'v2', ...options,
});

const TITLE = ['Title', 'Store'];
const X = '<p>Paragraph X</p>';
const Y = '<p>Paragraph Y</p>';
const NOTE = '<p>Local note</p>';

const H = {};
before(async () => {
  const [S, HERO, PA, PB, , COLS, LIST, PC] = await blocksOf(F);
  Object.assign(H, {
    S, HERO, PA, PB, COLS, LIST, PC, base: await blocksOf(F),
  });
  await Promise.all(Object.entries({
    PA2: '<p>Paragraph A upstream</p>',
    PAL: '<p>Paragraph A local</p>',
    PB2: '<p>Paragraph B upstream</p>',
    PC2: '<p>Closing C2</p>',
    X,
    X2: '<p>Paragraph X2</p>',
    Y,
    NOTE,
  }).map(async ([key, html]) => {
    H[key] = await unitOf(html);
    H[`r${key}`] = await reviewUnit(html);
  }));
});

const inherited = (hashes = H.base, version = '') => hashes.map((hash) => rec(hash, hash, version));
const rolloutBase = (hashes = H.base, path = PATH) => ['rolloutBase', formatRolloutBase(path, hashes)];
const closingC2 = () => [['Closing C', 'Closing C2']];

describe('migration from legacy rows', () => {
  describe('rolloutbase only', () => {
    it('reads every unit as inherited and replaces the row on the first write', async () => {
      const target = page(edit(['Paragraph A', 'Paragraph A local']), [TITLE, rolloutBase()]);
      const result = await smart(edit(...closingC2()), target);
      expect(result.report.outcome).to.equal(OUTCOME.written);
      expect(result.report.counts.applied).to.equal(1);
      expect(paragraphs(result.html)).to.deep.equal(['Paragraph A local', 'Paragraph B', 'Closing C2']);
      const records = [...inherited(H.base.slice(0, 7), 'v2'), rec(H.PC2, H.PC2, 'v2')];
      expect(rowsOf(result.html)).to.deep.equal([TITLE, stateRow(records)]);
      const again = await smart(edit(...closingC2()), result.html);
      expect(again.html).to.equal(null);
      expect(again.report.outcome).to.equal(OUTCOME.unchanged);
    });

    it('marks a card with no base content, since the records reference no version', async () => {
      const target = page(edit(['Paragraph A', 'Paragraph A local']), [rolloutBase()]);
      const calls = [];
      const result = await smart(edit(['Paragraph A', 'Paragraph A upstream']), target, {
        loadVersionHtml: async (id) => calls.push(id),
      });
      expect(groupsOf(result.html).map(({ reason }) => reason)).to.deep.equal([REASON.bothChanged]);
      expect(result.report.baselineContent).to.equal('missing');
      expect(calls).to.deep.equal([]);
      expect(result.html).to.not.include('da-diff-base');
      const records = inherited(H.base, 'v2');
      const pending = { g1: { span: [rec(H.PA)], proposal: [H.PA2], version: 'v2' } };
      expect(rowsOf(result.html)).to.deep.equal([
        stateRow([...records.slice(0, 2), { group: 'g1' }, ...records.slice(3)], pending),
      ]);
    });

    it('writes nothing while upstream equals the baseline', async () => {
      const target = page(edit(['Paragraph A', 'Paragraph A local']), [TITLE, rolloutBase()]);
      const result = await smart(F, target);
      expect(result.html).to.equal(null);
      expect(result.report.outcome).to.equal(OUTCOME.unchanged);
    });

    it('is replaced by a merge that records, and removed by one that does not', async () => {
      const target = page(edit(['Paragraph A', 'Paragraph A local']), [TITLE, rolloutBase()]);
      const recorded = await copy({
        source: page(F), target, behavior: 'merge', recordBaseline: true, sourceVersion: 'v2',
      });
      expect(groupsOf(recorded.html)).to.have.length(1);
      const records = H.base.map((hash) => rec(hash, hash, 'v2'));
      const pending = { g1: { span: [records[2]], proposal: [H.PA], version: 'v2' } };
      expect(rowsOf(recorded.html)).to.deep.equal([
        TITLE, stateRow([...records.slice(0, 2), { group: 'g1' }, ...records.slice(3)], pending),
      ]);
      const plain = await copy({ source: page(F), target, behavior: 'merge' });
      expect(groupsOf(plain.html)).to.have.length(1);
      expect(rowsOf(plain.html)).to.deep.equal([TITLE]);
    });

    it('counts as in sync for markInSync, which writes nothing', async () => {
      const target = page(edit(['Paragraph A', 'Paragraph A local']), [rolloutBase()]);
      const result = await v2Merge.markInSync({ source: page(F), target, path: PATH, ...hashing });
      expect(result).to.deep.equal({ sync: 'in-sync' });
    });

    it('is ignored when it belongs to another path, as for a copied page', async () => {
      const target = page(edit(['Paragraph A', 'Paragraph A local']), [rolloutBase(H.base, '/org/site/other.html')]);
      const result = await smart(F, target);
      expect(result.report.reason).to.equal(REASON.noBaseline);
      expect(groupsOf(result.html)).to.have.length(1);
      expect(rowsOf(result.html).map(([key]) => key)).to.deep.equal(['syncstate']);
      expect(stateOf(result.html).records[2]).to.deep.equal({ group: 'g1' });
    });
  });

  describe('rolloutbase with rejected hashes', () => {
    const upstream = () => edit(
      ['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`],
      ['<div class="columns">', `${Y}<div class="columns">`],
      ...closingC2(),
    );

    it('records a rejected unit that matches one upstream unit as a decided deletion in its gap', async () => {
      const target = page(F, [TITLE, rolloutBase(), ['rejectedHashes', `${H.rX},${H.rY}`]]);
      const result = await smart(upstream(), target);
      expect(paragraphs(result.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C2']);
      expect(groupsOf(result.html)).to.deep.equal([]);
      const [S, HERO, PA, PB, S2, COLS, LIST] = inherited(H.base, 'v2');
      const records = [S, HERO, PA, rec(H.X, null, 'v2'), PB, S2, rec(H.Y, null, 'v2'), COLS, LIST,
        rec(H.PC2, H.PC2, 'v2')];
      expect(rowsOf(result.html)).to.deep.equal([TITLE, stateRow(records)]);
      const again = await smart(upstream(), result.html);
      expect(again.html).to.equal(null);
      expect(again.report.outcome).to.equal(OUTCOME.unchanged);
    });

    it('records a rejected unit in a recording merge, as a merge review did, and prunes it from the row', async () => {
      const target = page(F, [TITLE, rolloutBase(), ['rejectedHashes', `${H.rX},aaaaaaaaaaaa`]]);
      const source = page(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`]));
      const result = await copy({
        source, target, behavior: 'merge', recordBaseline: true, sourceVersion: 'v2',
      });
      expect(result.report.counts.needsReview).to.equal(0);
      expect(paragraphs(result.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C']);
      const [S, HERO, PA, ...rest] = H.base.map((hash) => rec(hash, hash, 'v2'));
      expect(rowsOf(result.html)).to.deep.equal([
        TITLE, ['rejectedHashes', 'aaaaaaaaaaaa'], stateRow([S, HERO, PA, rec(H.X, null, 'v2'), ...rest]),
      ]);
      const next = await copy({
        source, target: result.html, behavior: 'merge', recordBaseline: true, sourceVersion: 'v2',
      });
      expect(next.report.counts.needsReview).to.equal(0);
      expect(next.html).to.equal(null);
    });

    it('treats a later upstream change to a migrated rejection as kept against upstream', async () => {
      const target = page(F, [rolloutBase(), ['rejectedHashes', H.rX]]);
      const migrated = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`], ...closingC2()), target);
      expect(rowsOf(migrated.html).map(([key]) => key)).to.deep.equal(['syncstate']);
      const changed = edit(['<p>Paragraph B</p>', '<p>Paragraph X2</p><p>Paragraph B</p>'], ...closingC2());
      const skipped = await smart(changed, migrated.html, { sourceVersion: 'v3' });
      expect(skipped.html).to.equal(null);
      expect(skipped.report.outcome).to.equal(OUTCOME.incomplete);
      expect(skipped.report.keptLocal)
        .to.deep.equal([{ records: [rec(H.X, null, 'v2')], upstream: [H.X2] }]);
      const marked = await smart(changed, migrated.html, { sourceVersion: 'v3', keptPolicy: 'mark' });
      expect(groupsOf(marked.html).map(({ reason }) => reason))
        .to.deep.equal([REASON.previouslyKeptLocal]);
    });

    it('keeps hashes that match no upstream unit on every write, pruned of the converted ones', async () => {
      const target = page(F, [TITLE, rolloutBase(), ['rejectedHashes', `aaaaaaaaaaaa,${H.rX}`]]);
      const source = edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`]);
      const quiet = await smart(source, target);
      expect(quiet.html).to.equal(null);
      expect(quiet.report.outcome).to.equal(OUTCOME.unchanged);
      const result = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`], ...closingC2()), target);
      expect(paragraphs(result.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C2']);
      const [S, HERO, PA, PB, S2, COLS, LIST] = inherited(H.base, 'v2');
      expect(rowsOf(result.html)).to.deep.equal([
        TITLE,
        ['rejectedHashes', 'aaaaaaaaaaaa'],
        stateRow([S, HERO, PA, rec(H.X, null, 'v2'), PB, S2, COLS, LIST, rec(H.PC2, H.PC2, 'v2')]),
      ]);
      const next = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`], ['Closing C', 'Closing C3']), result.html);
      expect(rowsOf(next.html).slice(0, 2)).to.deep.equal([TITLE, ['rejectedHashes', 'aaaaaaaaaaaa']]);
    });

    it('keeps out every new copy of a hash that matches several upstream units, and keeps the hash', async () => {
      const twice = edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>${X}`], ...closingC2());
      const target = page(F, [rolloutBase(), ['rejectedHashes', H.rX]]);
      const result = await smart(twice, target);
      expect(paragraphs(result.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C2']);
      const [S, HERO, PA, PB, S2, COLS, LIST] = inherited(H.base, 'v2');
      expect(rowsOf(result.html)).to.deep.equal([
        ['rejectedHashes', H.rX],
        stateRow([S, HERO, PA, rec(H.X, null, 'v2'), PB, rec(H.X, null, 'v2'), S2, COLS, LIST,
          rec(H.PC2, H.PC2, 'v2')]),
      ]);
      const next = await smart(twice, result.html);
      expect(next.html).to.equal(null);
      const changed = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>${X}`], ['Closing C', 'Closing C3']), result.html);
      expect(paragraphs(changed.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C3']);
      expect(rowsOf(changed.html)[0]).to.deep.equal(['rejectedHashes', H.rX]);
    });

    it('never removes a copy the baseline holds', async () => {
      const withX = edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`]);
      const base = await blocksOf(withX);
      const target = page(withX, [rolloutBase(base), ['rejectedHashes', H.rX]]);
      const same = await smart(withX, target);
      expect(same.html).to.equal(null);
      const twice = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>${X}`], ...closingC2()), target);
      expect(paragraphs(twice.html)).to.deep.equal(['Paragraph A', 'Paragraph X', 'Paragraph B', 'Closing C2']);
      const [S, HERO, PA, PX, PB, S2, COLS, LIST] = inherited(base, 'v2');
      expect(rowsOf(twice.html)).to.deep.equal([
        ['rejectedHashes', H.rX],
        stateRow([S, HERO, PA, PX, PB, rec(H.X, null, 'v2'), S2, COLS, LIST, rec(H.PC2, H.PC2, 'v2')]),
      ]);
    });
  });

  describe('accepted hashes', () => {
    const withNote = () => edit(['<p>Paragraph B</p>', `<p>Paragraph B</p>${NOTE}`]);

    it('are removed on the first sync state write of a smart-overwrite', async () => {
      const target = page(withNote(), [TITLE, rolloutBase(), ['acceptedHashes', H.rNOTE]]);
      const result = await smart(edit(...closingC2()), target);
      expect(paragraphs(result.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Local note', 'Closing C2']);
      expect(groupsOf(result.html)).to.deep.equal([]);
      const records = [...inherited(H.base.slice(0, 7), 'v2'), rec(H.PC2, H.PC2, 'v2')];
      expect(rowsOf(result.html)).to.deep.equal([TITLE, stateRow(records)]);
      const next = await smart(edit(['Paragraph A', 'Paragraph A upstream'], ...closingC2()), result.html);
      expect(groupsOf(next.html)).to.deep.equal([]);
      expect(paragraphs(next.html)).to.include('Local note');
    });

    it('become local-only records in a first review, so the unit is not offered again', async () => {
      const target = page(withNote(), [TITLE, ['acceptedHashes', H.rNOTE]]);
      const first = await smart(F, target);
      expect(first.report.reason).to.equal(REASON.noBaseline);
      expect(groupsOf(first.html)).to.deep.equal([]);
      const records = H.base.map((hash) => rec(hash, hash, 'v2'));
      records.splice(4, 0, rec(null, H.NOTE));
      expect(rowsOf(first.html)).to.deep.equal([TITLE, stateRow(records)]);
      const next = await smart(edit(...closingC2()), first.html);
      expect(groupsOf(next.html)).to.deep.equal([]);
      expect(paragraphs(next.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Local note', 'Closing C2']);
    });

    it('are honored by a recording merge, and the decision is kept in the records', async () => {
      const target = page(withNote(), [TITLE, rolloutBase(), ['acceptedHashes', H.rNOTE]]);
      const first = await copy({
        source: page(F), target, behavior: 'merge', recordBaseline: true, sourceVersion: 'v2',
      });
      expect(first.report.counts.needsReview).to.equal(0);
      const records = H.base.map((hash) => rec(hash, hash, 'v2'));
      records.splice(4, 0, rec(null, H.NOTE));
      expect(rowsOf(first.html)).to.deep.equal([TITLE, stateRow(records)]);
      const next = await copy({
        source: page(F), target: first.html, behavior: 'merge', recordBaseline: true, sourceVersion: 'v2',
      });
      expect(next.html).to.equal(null);
      expect(next.report.counts.needsReview).to.equal(0);
    });
  });

  describe('rejected hashes on a page with a sync state', () => {
    it('keeps a rejected unit out when upstream restores it after the sync state was written', async () => {
      const target = page(F, [TITLE, rolloutBase(), ['rejectedHashes', H.rX]]);
      const first = await smart(edit(...closingC2()), target);
      const records = [...H.base.slice(0, 7), H.PC2].map((hash) => rec(hash, hash, 'v2'));
      expect(rowsOf(first.html)).to.deep.equal([TITLE, ['rejectedHashes', H.rX], stateRow(records)]);
      const restored = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`], ['Closing C', 'Closing C3']), first.html, { sourceVersion: 'v3' });
      expect(groupsOf(restored.html)).to.deep.equal([]);
      expect(paragraphs(restored.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C3']);
      const [S, HERO, PA, PB, S2, COLS, LIST] = inherited(H.base, 'v3');
      expect(rowsOf(restored.html)).to.deep.equal([
        TITLE, stateRow([S, HERO, PA, rec(H.X, null, 'v3'), PB, S2, COLS, LIST, rec(await unitOf('<p>Closing C3</p>'), undefined, 'v3')]),
      ]);
    });

    it('keeps out a unit rejected by an old editor, and keeps hashes that convert nothing as they are', async () => {
      const synced = await smart(F, page(F), { sourceVersion: 'v1' });
      const target = synced.html.replace('<div class="da-metadata">', `<div class="da-metadata"><div><div>rejectedHashes</div><div>aaaaaaaaaaaa,${H.rX}</div></div>`);
      const source = edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`], ...closingC2());
      const result = await smart(source, target);
      expect(paragraphs(result.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C2']);
      const [S, HERO, PA, PB, S2, COLS, LIST] = inherited(H.base, 'v2');
      const records = [S, HERO, PA, rec(H.X, null, 'v2'), PB, S2, COLS, LIST, rec(H.PC2, H.PC2, 'v2')];
      expect(rowsOf(result.html)).to.deep.equal([['rejectedHashes', 'aaaaaaaaaaaa'], stateRow(records)]);
      const again = await smart(source, result.html);
      expect(again.html).to.equal(null);
      expect(again.report.outcome).to.equal(OUTCOME.unchanged);
      const next = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`], ['Closing C', 'Closing C3']), result.html);
      expect(rowsOf(next.html)[0]).to.deep.equal(['rejectedHashes', 'aaaaaaaaaaaa']);
      expect(paragraphs(next.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C3']);
    });

    it('honors a rejection in a recording merge, and keeps the hashes that convert nothing', async () => {
      const synced = await smart(F, page(F), { sourceVersion: 'v1' });
      const target = synced.html.replace('<div class="da-metadata">', `<div class="da-metadata"><div><div>rejectedHashes</div><div>aaaaaaaaaaaa,${H.rX}</div></div>`);
      const source = page(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`]));
      const merged = await copy({
        source, target, behavior: 'merge', recordBaseline: true, sourceVersion: 'v2',
      });
      expect(merged.report.counts.needsReview).to.equal(0);
      expect(paragraphs(merged.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C']);
      const [S, HERO, PA, ...rest] = H.base.map((hash) => rec(hash, hash, 'v2'));
      expect(rowsOf(merged.html)).to.deep.equal([
        ['rejectedHashes', 'aaaaaaaaaaaa'], stateRow([S, HERO, PA, rec(H.X, null, 'v2'), ...rest]),
      ]);
      const again = await copy({
        source, target: merged.html, behavior: 'merge', recordBaseline: true, sourceVersion: 'v2',
      });
      expect(again.html).to.equal(null);
    });
  });

  it('reads camelCase and duplicated case-variant rows, and replaces them all', async () => {
    const target = page(F, [
      TITLE,
      ['rolloutBase', formatRolloutBase(PATH, H.base)],
      ['rejectedHashes', H.rX],
      ['acceptedHashes', 'bbbbbbbbbbbb'],
      ['RejectedHashes', 'aaaaaaaaaaaa'],
      ['acceptedhashes', 'cccccccccccc'],
    ]);
    const result = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`], ...closingC2()), target);
    expect(paragraphs(result.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Closing C2']);
    const [S, HERO, PA, PB, S2, COLS, LIST] = inherited(H.base, 'v2');
    expect(rowsOf(result.html)).to.deep.equal([
      TITLE,
      ['rejectedHashes', 'aaaaaaaaaaaa'],
      stateRow([S, HERO, PA, rec(H.X, null, 'v2'), PB, S2, COLS, LIST, rec(H.PC2, H.PC2, 'v2')]),
    ]);
  });

  describe('rows it cannot read', () => {
    const malformed = [
      ['rolloutbase', 'not a baseline'],
      ['rolloutbase', `${PATH}|nothex`],
      ['rolloutbase', `${PATH}|a|b`],
      ['syncstate', '2|whatever'],
      ['syncstate', `1|${PATH}||nothex|`],
      ['syncstate', `1|${PATH}||#g1|g1=bad`],
    ];

    malformed.forEach(([key, value]) => {
      it(`falls back to a first review for ${key} "${value}"`, async () => {
        const target = page(edit(['Paragraph A', 'Paragraph A local']), [TITLE, [key, value]]);
        const result = await smart(F, target);
        expect(result.report.reason).to.equal(REASON.noBaseline);
        expect(groupsOf(result.html)).to.have.length(1);
        const records = H.base.map((hash) => rec(hash, hash, 'v2'));
        const pending = { g1: { span: [records[2]], proposal: [H.PA], version: 'v2' } };
        expect(rowsOf(result.html)).to.deep.equal([
          TITLE, stateRow([...records.slice(0, 2), { group: 'g1' }, ...records.slice(3)], pending),
        ]);
      });
    });

    it('reads rolloutbase when the sync state is malformed', async () => {
      const target = page(edit(['Paragraph A', 'Paragraph A local']), [['SyncState', '1|bad'], rolloutBase()]);
      const result = await smart(edit(...closingC2()), target);
      expect(groupsOf(result.html)).to.deep.equal([]);
      expect(rowsOf(result.html)).to.deep.equal([
        stateRow([...inherited(H.base.slice(0, 7), 'v2'), rec(H.PC2, H.PC2, 'v2')], {}, 'SyncState'),
      ]);
    });
  });

  it('remaps hashes stored before canonicalizing and before <pre> whitespace counted', async () => {
    const pre = '<pre><code>if ready:\n    finish()</code></pre>';
    const raw = edit(['<h1>', '<h1 id="welcome">']);
    const rawBase = await rawMerge.getBlockHashes({ doc: rawMerge.parse(page(raw)), ...hashing });
    const preEl = canonical(`<div>${pre}</div>`).querySelector('pre');
    const oldReject = reviewHash(preEl, { legacyPre: true });
    expect(rawBase).to.not.deep.equal(H.base);
    expect(oldReject).to.not.equal(reviewHash(preEl));
    const target = page(raw, [['rolloutbase', formatRolloutBase(PATH, rawBase)], ['rejectedHashes', oldReject]]);
    const result = await smart(edit(['<p>Paragraph B</p>', `${pre}<p>Paragraph B</p>`], ...closingC2()), target);
    expect(result.report.legacyHashes).to.be.greaterThan(1);
    expect(result.html).to.not.include('finish()');
    expect(groupsOf(result.html)).to.deep.equal([]);
    const [S, HERO, PA, ...rest] = inherited(H.base.slice(0, 7), 'v2');
    const preHash = await unitOf(pre);
    expect(rowsOf(result.html)).to.deep.equal([
      stateRow([S, HERO, PA, rec(preHash, null, 'v2'), ...rest, rec(H.PC2, H.PC2, 'v2')]),
    ]);
  });

  describe('open legacy markers', () => {
    const card = (group = ' data-diff-group="g1"') => edit([
      '<p>Paragraph A</p>',
      `<da-diff-deleted data-mdast="ignore"${group} data-diff-side="source" data-diff-kind="changed"><p>Paragraph A upstream</p></da-diff-deleted><p da-diff-added=""${group} data-diff-side="local" data-diff-kind="changed">Paragraph A local</p>`,
    ]);

    it('keeps an open card on a page with rolloutbase, and offers it again until it is resolved', async () => {
      const target = page(card(), [rolloutBase()]);
      const source = edit(['Paragraph A', 'Paragraph A upstream'], ...closingC2());
      const result = await smart(source, target);
      expect(groupsOf(result.html).map(({ id }) => id)).to.deep.equal(['g1']);
      expect(paragraphs(result.html)).to.include('Closing C2');
      expect(rowsOf(result.html)).to.deep.equal([
        stateRow([...inherited(H.base.slice(0, 2), 'v2'), rec(H.PA),
          ...inherited(H.base.slice(3, 7), 'v2'), rec(H.PC2, H.PC2, 'v2')]),
      ]);
      const resolved = v2Merge.resolveHtml(result.html, 'g1', CHOICE.mine, hashing);
      expect(v2Merge.commitReviewHtml(resolved, hashing))
        .to.deep.equal({ committed: [], pending: [], html: null });
      const next = await smart(source, resolved);
      expect(groupsOf(next.html).map(({ reason }) => reason)).to.deep.equal([REASON.bothChanged]);
    });

    it('rebuilds open markup as a first review on a page without records', async () => {
      const result = await smart(edit(['Paragraph A', 'Paragraph A upstream']), page(card('')));
      expect(result.report.reason).to.equal(REASON.noBaseline);
      expect(groupsOf(result.html)).to.have.length(1);
      const records = H.base.map((hash) => rec(hash, hash, 'v2'));
      records[2] = rec(H.PA2, H.PA2, 'v2');
      const pending = { g1: { span: [records[2]], proposal: [H.PA2], version: 'v2' } };
      expect(rowsOf(result.html)).to.deep.equal([
        stateRow([...records.slice(0, 2), { group: 'g1' }, ...records.slice(3)], pending),
      ]);
    });
  });

  it('uses the sync state over rolloutbase, honors rejected hashes, and removes the rows on write', async () => {
    const stale = await blocksOf(edit(['Paragraph A', 'Paragraph A old']));
    const target = page(edit(['Paragraph A', 'Paragraph A local']), [
      TITLE,
      ['syncstate', formatSyncState({ path: PATH, records: inherited() })],
      rolloutBase(stale),
      ['acceptedHashes', H.rPAL],
      ['rejectedHashes', H.rX],
    ]);
    const result = await smart(edit(['<p>Paragraph B</p>', `<p>Paragraph B upstream</p>${X}`]), target);
    expect(groupsOf(result.html)).to.deep.equal([]);
    expect(paragraphs(result.html)).to.deep.equal(['Paragraph A local', 'Paragraph B upstream', 'Closing C']);
    const [S, HERO, PA, , ...rest] = inherited(H.base, 'v2');
    expect(rowsOf(result.html)).to.deep.equal([
      TITLE, stateRow([S, HERO, PA, rec(H.PB2, H.PB2, 'v2'), rec(H.X, null, 'v2'), ...rest]),
    ]);
  });

  it('leaves legacy rows untouched for a snapshot', async () => {
    const rows = [TITLE, rolloutBase(), ['acceptedHashes', H.rNOTE], ['rejectedHashes', H.rX]];
    const target = page(edit(['Paragraph A', 'Paragraph A local']), rows);
    const source = edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`]);
    const merged = await smart(source, target, { path: SNAPSHOT });
    expect(rowsOf(merged.html)).to.deep.equal(rows);
    const fromSnapshot = await smart(source, target, { sourcePath: SNAPSHOT });
    expect(rowsOf(fromSnapshot.html)).to.deep.equal(rows);
    const plain = await copy({
      source: page(source), target, path: SNAPSHOT, behavior: 'merge', recordBaseline: true,
    });
    expect(rowsOf(plain.html)).to.deep.equal(rows);
  });

  it('keeps legacy review hashes for a merge that does not record, and drops the sync state', async () => {
    const target = page(edit(['<p>Paragraph B</p>', `<p>Paragraph B</p>${NOTE}`]), [
      TITLE,
      ['syncstate', formatSyncState({ path: PATH, records: inherited() })],
      rolloutBase(),
      ['acceptedHashes', H.rNOTE],
      ['rejectedHashes', H.rX],
    ]);
    const source = page(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`]));
    const first = await copy({ source, target, behavior: 'merge' });
    expect(first.report.counts.needsReview).to.equal(0);
    expect(paragraphs(first.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Local note', 'Closing C']);
    expect(rowsOf(first.html)).to.deep.equal([TITLE, ['acceptedHashes', H.rNOTE], ['rejectedHashes', H.rX]]);
    const next = await copy({ source, target: first.html, behavior: 'merge' });
    expect(next.report.counts.needsReview).to.equal(0);
    expect(paragraphs(next.html ?? first.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Local note', 'Closing C']);
    expect(rowsOf(next.html ?? first.html)).to.deep.equal(rowsOf(first.html));
  });

  it('marks a page in sync and drops every legacy row', async () => {
    const target = page(edit(['Paragraph A', 'Paragraph A local']), [
      TITLE, ['acceptedHashes', H.rPAL], ['rejectedHashes', H.rX],
    ]);
    const result = await v2Merge.markInSync({
      source: page(F), target, path: PATH, ...hashing, sourceVersion: 'v1',
    });
    expect(result.sync).to.equal('marked');
    expect(paragraphs(result.html)).to.deep.equal(['Paragraph A local', 'Paragraph B', 'Closing C']);
    expect(rowsOf(result.html)).to.deep.equal([TITLE, stateRow(H.base.map((hash) => rec(hash, hash, 'v1')))]);
  });

  describe('round trip with an editor that writes review hashes', () => {
    it('reads the hashes of a page without a sync state at its first rollout', async () => {
      const source = page(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`]));
      const target = page(edit(['<p>Paragraph B</p>', `<p>Paragraph B</p>${NOTE}`]), [TITLE]);
      const review = await copy({ source, target, behavior: 'merge' });
      expect(rowsOf(review.html)).to.deep.equal([TITLE]);
      const ids = groupsOf(review.html).map(({ id }) => id);
      expect(ids).to.have.length(2);
      const resolved = ids
        .reduce((html, id) => v2Merge.resolveHtml(html, id, CHOICE.mine, hashing), review.html);
      expect(rowsOf(resolved)).to.have.deep.members([TITLE, ['acceptedHashes', H.rNOTE], ['rejectedHashes', H.rX]]);
      const first = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`]), resolved);
      expect(groupsOf(first.html)).to.deep.equal([]);
      expect(paragraphs(first.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Local note', 'Closing C']);
      const [S, HERO, PA, , ...rest] = H.base.map((hash) => rec(hash, hash, 'v2'));
      expect(rowsOf(first.html)).to.have.deep.members([
        TITLE, stateRow([S, HERO, PA, rec(H.X, null, 'v2'), rec(H.PB, H.PB, 'v2'), rec(null, H.NOTE), ...rest]),
      ]);
      const next = await smart(edit(['<p>Paragraph B</p>', `${X}<p>Paragraph B</p>`], ...closingC2()), first.html);
      expect(groupsOf(next.html)).to.deep.equal([]);
      expect(paragraphs(next.html)).to.deep.equal(['Paragraph A', 'Paragraph B', 'Local note', 'Closing C2']);
    });

    it('offers a card again when an old editor resolved it on a page with a sync state, with its rejection recorded', async () => {
      const synced = await smart(F, page(F), { sourceVersion: 'v1' });
      const target = synced.html.replace('Paragraph A', 'Paragraph A local');
      const source = edit(['Paragraph A', 'Paragraph A upstream']);
      const card = await smart(source, target);
      const resolved = v2Merge.resolveHtml(card.html, 'g1', CHOICE.mine, hashing)
        .replace('<div class="da-metadata">', `<div class="da-metadata"><div><div>acceptedHashes</div><div>${H.rPAL}</div></div><div><div>rejectedHashes</div><div>${H.rPA2}</div></div>`);
      expect(rowsOf(resolved).map(([key]) => key)).to.deep.equal(['acceptedHashes', 'rejectedHashes', 'syncstate']);
      const next = await smart(source, resolved);
      expect(groupsOf(next.html).map(({ reason }) => reason)).to.deep.equal([REASON.bothChanged]);
      expect(rowsOf(next.html).map(([key]) => key)).to.deep.equal(['syncstate']);
      expect(groupsOf(next.html).map(({ kinds }) => kinds)).to.deep.equal([['removed']]);
      expect(stateOf(next.html).pending.g1).to.deep.equal({
        span: [rec(H.PA2, null, 'v2'), rec(H.PA, H.PA, 'v1')], proposal: [H.PA2], version: 'v2',
      });
      const kept = v2Merge.resolveHtml(next.html, 'g1', CHOICE.mine, hashing);
      const committed = v2Merge.commitReviewHtml(kept, hashing);
      expect(committed.committed).to.deep.equal(['g1']);
      expect(stateOf(committed.html).records[2]).to.deep.equal(rec(H.PA2, H.PAL, 'v2'));
      const again = await smart(source, committed.html);
      expect(again.html).to.equal(null);
    });
  });
});
