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
import { expect, dom, spy } from './test-utils.js';
import { v2Merge, adapter } from './resolve-utils.js';
import MergeEngine, {
  SYNC_STATE_KEY, CHOICE, OUTCOME, REASON, DA_METADATA_SELECTOR, parseSyncState, formatSyncState,
  readSyncState, recordDecision, formatRolloutBase, getElementMetadata, COMMIT_REASON,
  commitRecords,
} from '../src/index.js';
import * as resolveEntry from '../src/resolve-entry.js';

const PATH = '/org/site/page.html';
const SNAPSHOT = '/org/site/.snapshots/s1/page.html';
const site = 'site';
const config = { config: { data: [] } };
const hashing = { site, config };

const rows = (metadata) => Object.entries(metadata)
  .map(([key, value]) => `<div><div>${key}</div><div>${value}</div></div>`).join('');

const page = (main, metadata = {}) => `<body><header></header><main>${main}</main>${
  Object.keys(metadata).length ? `<div class="da-metadata">${rows(metadata)}</div>` : ''
}<footer></footer></body>`;

const BASE = '<div><p>A</p><p>B</p><p>C</p></div>';
const rec = (base, memo = base, version = '') => ({ base, memo, version: base ? version : '' });
const copy = (options) => v2Merge.applyCopy({
  path: PATH, ...hashing, ...options,
});
const stateOf = (html) => v2Merge.readSyncState(html, PATH);
const metadataOf = (html) => getElementMetadata(
  v2Merge.parse(html).querySelector(DA_METADATA_SELECTOR),
);
const mainOf = (html) => v2Merge.parse(html).querySelector('main');
const textOf = (html) => mainOf(html).textContent;
const resolveOnly = (html, groupId, choice, options = hashing) => v2Merge
  .resolveHtml(html, groupId, choice, options);
const commit = (html, options = hashing) => v2Merge.commitReviewHtml(html, options);
const resolve = (html, groupId, choice, options = hashing) => {
  const resolved = resolveOnly(html, groupId, choice, options);
  return commit(resolved, options).html ?? resolved;
};

const hashesOf = async (main, options = hashing) => v2Merge.getBlockHashes({
  doc: v2Merge.parse(adapter.canonicalize(page(main))), ...options,
});
const unit = async (html, options) => (await hashesOf(`<div>${html}</div>`, options))[1];
const H = {};
before(async () => {
  [H.S] = await hashesOf('<div></div>');
  await Promise.all(['A', 'A2', 'A3', 'A local', 'B', 'B2', 'B3', 'B local', 'C', 'C2', 'C local', 'D', 'X', 'Up', 'Mine', 'Intro', 'New']
    .map(async (text) => { H[text] = await unit(`<p>${text}</p>`); }));
});

const withState = (main, records, pending = {}, extra = {}) => page(main, {
  [SYNC_STATE_KEY]: formatSyncState({ path: PATH, records, pending }), ...extra,
});

const inSync = async () => {
  const first = await copy({ source: page(BASE), target: page(BASE), sourceVersion: 'v1' });
  return first.html;
};

const UPSTREAM = page('<div><p>A2</p><p>X</p><p>B</p><p>C</p></div>');

const conflict = async (options = {}) => {
  const target = (await inSync()).replace('<p>A</p>', '<p>A local</p>');
  return copy({
    source: UPSTREAM, target, sourceVersion: 'v2', ...options,
  });
};

const cardMarkup = (group, upstream, local) => `<da-diff-deleted data-mdast="ignore" data-diff-group="${group}" data-diff-side="source" data-diff-kind="changed" data-diff-reason="both-changed"><p>${upstream}</p></da-diff-deleted><p da-diff-added="" data-diff-group="${group}" data-diff-side="local" data-diff-kind="changed">${local}</p>`;

const adjacentCards = async () => withState(
  `<div>${cardMarkup('g1', 'A2', 'A local')}${cardMarkup('g2', 'B2', 'B local')}<p>C</p></div>`,
  [rec(H.S, H.S, 'v2'), { group: 'g1' }, { group: 'g2' }, rec(H.C, H.C, 'v2')],
  {
    g1: { span: [rec(H.A, H.A, 'v1')], proposal: [H.A2], version: 'v2' },
    g2: { span: [rec(H.B, H.B, 'v1')], proposal: [H.B2], version: 'v2' },
  },
);

describe('sync state', () => {
  describe('format', () => {
    const a = 'aaaaaaaaaaaa';
    const b = 'bbbbbbbbbbbb';
    const c = 'cccccccccccc';
    const state = {
      path: PATH,
      records: [rec(a, a, 'v1'), rec(b, c, 'v2'), rec(a, null, 'v1'), rec(null, c), { group: 'g1' }],
      pending: { g1: { span: [rec(b, b, 'v1')], proposal: [c, a], version: 'v2' } },
    };
    const value = `1|${PATH}|v1,v2|${a};${b}:${c}@1;${a}:-;-:${c};#g1|g1=${b}>${c},${a}@1`;

    it('writes records, placeholders, pending entries, and a version table', () => {
      expect(formatSyncState(state)).to.equal(value);
      expect(formatSyncState({ path: '/ORG/site/page.html', records: [], pending: {} }))
        .to.equal(`1|${PATH}|||`);
    });

    it('reads what it writes', () => {
      expect(parseSyncState(value, PATH)).to.deep.equal(state);
      expect(parseSyncState(`1|${PATH}|a%7Cb,|${a};${b}@1|`, PATH).records)
        .to.deep.equal([rec(a, a, 'a|b'), rec(b, b, '')]);
    });

    it('ignores a state for another path, or one it cannot read', () => {
      expect(parseSyncState(value, '/org/site/other.html')).to.equal(null);
      expect(parseSyncState(value, '/ORG/site/page.html')).to.not.equal(null);
      [
        `2|${PATH}||${a}|`, `1|${PATH}||${a}`, `1|${PATH}||nothex|`, `1|${PATH}||-|`,
        `1|${PATH}||${a}@1|`, `1|${PATH}||#g1|g1=${a}>bad`, null,
      ].forEach((bad) => expect(parseSyncState(bad, PATH), bad).to.equal(null));
    });

    it('writes and reads the context of a pending entry, and reads an entry without one', () => {
      const context = {
        path: PATH,
        records: [rec(a, a, 'v1'), { group: 'g1' }, { group: 'g2' }, { group: 'g3' }],
        pending: {
          g1: {
            span: [rec(b, b, 'v1')], proposal: [c], context: { before: [a], after: [b, c] }, version: 'v2',
          },
          g2: { span: [], proposal: [a], context: { before: [], after: [c] }, version: 'v1' },
          g3: { span: [rec(c, c, 'v2')], proposal: [], version: 'v2' },
        },
      };
      const text = `1|${PATH}|v1,v2|${a};#g1;#g2;#g3|g1=${b}>${c}>${a}/${b},${c}@1;g2=>${a}>/${c};g3=${c}@1>@1`;
      expect(formatSyncState(context)).to.equal(text);
      expect(parseSyncState(text, PATH)).to.deep.equal(context);
      expect(parseSyncState(`1|${PATH}|v1,v2|#g3|g3=${c}@1>>/@1`, PATH).pending)
        .to.deep.equal({ g3: context.pending.g3 });
      [`1|${PATH}||#g1|g1=>${a}>bad/`, `1|${PATH}||#g1|g1=>${a}>${a}`, `1|${PATH}||#g1|g1=>${a}>${a}/${b}/${c}`]
        .forEach((bad) => expect(parseSyncState(bad, PATH), bad).to.equal(null));
    });

    it('reads the row whatever the case of its key', () => {
      const html = page('<div><p>A</p></div>', { SyncState: value });
      expect(readSyncState(v2Merge.parse(html).querySelector(DA_METADATA_SELECTOR), PATH))
        .to.deep.equal(state);
      expect(v2Merge.readSyncState(html, PATH)).to.deep.equal(state);
      expect(v2Merge.readSyncState(html, '/org/site/other.html')).to.equal(null);
      expect(resolveEntry.SYNC_STATE_KEY).to.equal('syncstate');
    });
  });

  describe('smart-overwrite', () => {
    it('records every unit with the source version', async () => {
      const html = await inSync();
      expect(stateOf(html).records).to.deep.equal([H.S, H.A, H.B, H.C].map((h) => rec(h, h, 'v1')));
      expect(html).to.not.include('rolloutbase');
    });

    it('never moves the record of a local edit, so a later upstream change is a conflict', async () => {
      const target = (await inSync()).replace('<p>A</p>', '<p>A local</p>');
      const applied = await copy({ source: page('<div><p>A</p><p>B2</p><p>C</p></div>'), target, sourceVersion: 'v2' });
      expect(textOf(applied.html)).to.equal('A localB2C');
      expect(stateOf(applied.html).records)
        .to.deep.equal([rec(H.S, H.S, 'v2'), rec(H.A, H.A, 'v2'), rec(H.B2, H.B2, 'v2'), rec(H.C, H.C, 'v2')]);
      const next = await copy({ source: page('<div><p>A2</p><p>X</p><p>B2</p><p>C</p></div>'), target: applied.html, sourceVersion: 'v3' });
      expect(next.report.groups.map(({ reason }) => reason)).to.deep.equal(['both-changed']);
    });

    it('records the same change on both sides as inherited, without a card', async () => {
      const target = (await inSync()).replace('<p>A</p>', '<p>A2</p>');
      const result = await copy({ source: page('<div><p>A2</p><p>B</p><p>C</p></div>'), target, sourceVersion: 'v2' });
      expect(result.report.counts.needsReview).to.equal(0);
      expect(stateOf(result.html ?? target).records[1]).to.deep.equal(rec(H.A2, H.A2, 'v2'));
    });

    it('keeps the span of an open card and its proposal', async () => {
      const result = await conflict();
      expect(result.report.groups).to.have.length(1);
      const { records, pending } = stateOf(result.html);
      expect(records).to.deep.equal([rec(H.S, H.S, 'v2'), { group: 'g1' }, rec(H.B, H.B, 'v2'), rec(H.C, H.C, 'v2')]);
      expect(pending).to.deep.equal({ g1: { span: [rec(H.A, H.A, 'v1')], proposal: [H.A2, H.X], version: 'v2' } });
    });

    it('does not ask again about a proposal the author preserved', async () => {
      const card = await conflict();
      const preserved = resolve(card.html, 'g1', CHOICE.mine);
      expect(stateOf(preserved).records[1]).to.deep.equal(rec(H.A2, H['A local'], 'v2'));
      expect(stateOf(preserved).pending).to.deep.equal({});
      expect(stateOf(preserved).records[2]).to.deep.equal(rec(H.X, null, 'v2'));
      const again = await copy({ source: UPSTREAM, target: preserved, sourceVersion: 'v2' });
      expect(again.html).to.equal(null);
      expect(again.report.outcome).to.equal(OUTCOME.unchanged);
    });

    describe('a unit kept against upstream, changed again upstream', () => {
      const keptAgain = async (options) => {
        const preserved = resolve((await conflict()).html, 'g1', CHOICE.mine);
        const result = await copy({
          source: page('<div><p>A3</p><p>B</p><p>C</p></div>'), target: preserved, sourceVersion: 'v3', ...options,
        });
        return { preserved, result };
      };

      it('keeps the page and moves the record to upstream', async () => {
        const { preserved, result } = await keptAgain();
        expect(result.report.outcome).to.equal(OUTCOME.written);
        expect(result.report.counts.skipped).to.equal(1);
        expect(textOf(result.html)).to.equal(textOf(preserved));
        expect(stateOf(result.html).records[1]).to.deep.equal(rec(H.A3, H['A local'], 'v3'));
        const again = await copy({ source: page('<div><p>A3</p><p>B</p><p>C</p></div>'), target: result.html, sourceVersion: 'v3' });
        expect(again.html).to.equal(null);
        expect(again.report.outcome).to.equal(OUTCOME.unchanged);
      });
    });

    it('refreshes an open card when upstream changes it again', async () => {
      const card = await conflict();
      const result = await copy({ source: page('<div><p>A3</p><p>B</p><p>C</p></div>'), target: card.html, sourceVersion: 'v3' });
      const main = mainOf(result.html);
      expect(main.querySelector('da-diff-deleted').textContent).to.equal('A3');
      expect(main.querySelector('da-diff-deleted').getAttribute('data-diff-group')).to.equal('g1');
      expect(main.querySelector('[da-diff-added]').textContent).to.equal('A local');
      expect(main.querySelectorAll('[data-diff-group]')).to.have.length(2);
      const { records, pending } = stateOf(result.html);
      expect(records[1]).to.deep.equal({ group: 'g1' });
      expect(pending.g1).to.deep.equal({ span: [rec(H.A, H.A, 'v1')], proposal: [H.A3], version: 'v3' });
      const quiet = await copy({ source: page('<div><p>A3</p><p>B</p><p>C</p></div>'), target: result.html, sourceVersion: 'v3' });
      expect(quiet.html).to.equal(null);
      expect(quiet.report.outcome).to.equal(OUTCOME.needsReview);
    });

    it('withdraws an open card when upstream returns to the base, keeping the local side', async () => {
      const card = await conflict();
      const refreshed = await copy({ source: page('<div><p>A3</p><p>B</p><p>C</p></div>'), target: card.html, sourceVersion: 'v3' });
      expect(mainOf(refreshed.html).querySelector('da-diff-deleted').textContent).to.equal('A3');
      expect(stateOf(refreshed.html).pending.g1)
        .to.deep.equal({ span: [rec(H.A, H.A, 'v1')], proposal: [H.A3], version: 'v3' });
      await Promise.all([card.html, refreshed.html].map(async (html) => {
        const result = await copy({ source: page(BASE), target: html, sourceVersion: 'v4' });
        expect(result.report.outcome).to.equal(OUTCOME.written);
        expect(result.report.counts.needsReview).to.equal(0);
        expect(mainOf(result.html).innerHTML).to.equal('<div><p>A local</p><p>B</p><p>C</p></div>');
        expect(stateOf(result.html)).to.deep.include({
          records: [H.S, H.A, H.B, H.C].map((h) => rec(h, h, 'v4')),
          pending: {},
        });
        const again = await copy({ source: page(BASE), target: result.html, sourceVersion: 'v4' });
        expect(again.html).to.equal(null);
      }));
    });

    it('withdraws an open card upstream no longer changes while it changes another unit', async () => {
      const card = await conflict();
      const result = await copy({ source: page('<div><p>A</p><p>B</p><p>C2</p></div>'), target: card.html, sourceVersion: 'v3' });
      expect(result.report.counts.needsReview).to.equal(0);
      expect(mainOf(result.html).innerHTML).to.equal('<div><p>A local</p><p>B</p><p>C2</p></div>');
      const { records, pending } = stateOf(result.html);
      expect(records.slice(0, 3)).to.deep.equal([rec(H.S, H.S, 'v3'), rec(H.A, H.A, 'v3'), rec(H.B, H.B, 'v3')]);
      expect(pending).to.deep.equal({});
    });

    describe('adjacent open cards in one container', () => {
      const twoCards = adjacentCards;
      const groupIdsOf = (html) => [...new Set([...mainOf(html).querySelectorAll('[data-diff-group]')]
        .map((el) => el.getAttribute('data-diff-group')))];

      it('withdraws both when upstream returns to the base', async () => {
        const result = await copy({ source: page(BASE), target: await twoCards(), sourceVersion: 'v3' });
        expect(result.html).to.not.equal(null);
        expect(result.report.counts.needsReview).to.equal(0);
        expect(mainOf(result.html).innerHTML).to.equal('<div><p>A local</p><p>B local</p><p>C</p></div>');
        expect(stateOf(result.html)).to.deep.include({
          records: [H.S, H.A, H.B, H.C].map((h) => rec(h, h, 'v3')),
          pending: {},
        });
        const accepted = v2Merge.resolveAllHtml(result.html, CHOICE.source, hashing) ?? result.html;
        const committed = commit(accepted).html ?? accepted;
        expect(textOf(committed)).to.equal('A localB localC');
        expect(stateOf(committed).records).to.deep.equal([H.S, H.A, H.B, H.C].map((h) => rec(h, h, 'v3')));
        const again = await copy({ source: page(BASE), target: result.html, sourceVersion: 'v3' });
        expect(again.html).to.equal(null);
      });

      it('withdraws the card whose upstream reverted and keeps its neighbor open', async () => {
        const html = await twoCards();
        const result = await copy({ source: page('<div><p>A</p><p>B2</p><p>C</p></div>'), target: html, sourceVersion: 'v3' });
        expect(result.html).to.not.equal(null);
        expect(groupIdsOf(result.html)).to.deep.equal(['g2']);
        expect(mainOf(result.html).querySelector('da-diff-deleted').textContent).to.equal('B2');
        expect(textOf(result.html)).to.equal('A localB2B localC');
        expect(stateOf(result.html)).to.deep.include({
          records: [rec(H.S, H.S, 'v3'), rec(H.A, H.A, 'v3'), { group: 'g2' }, rec(H.C, H.C, 'v3')],
          pending: {
            g2: {
              span: [rec(H.B, H.B, 'v1')], proposal: [H.B2], context: { before: [H['A local']], after: [] }, version: 'v3',
            },
          },
        });
        const accepted = resolve(result.html, 'g2', CHOICE.source);
        expect(textOf(accepted)).to.equal('A localB2C');
        expect(stateOf(accepted)).to.deep.include({
          records: [H.S, H.A, H.B2, H.C].map((h) => rec(h, h, 'v3')),
          pending: {},
        });
        const again = await copy({ source: page('<div><p>A</p><p>B2</p><p>C</p></div>'), target: accepted, sourceVersion: 'v3' });
        expect(again.report.counts.needsReview).to.equal(0);
        expect(textOf(again.html ?? accepted)).to.equal('A localB2C');
      });

      it('withdraws the card whose upstream reverted and refreshes its neighbor', async () => {
        const html = await twoCards();
        const result = await copy({ source: page('<div><p>A</p><p>B3</p><p>C</p></div>'), target: html, sourceVersion: 'v3' });
        expect(result.html).to.not.equal(null);
        expect(groupIdsOf(result.html)).to.deep.equal(['g2']);
        expect(mainOf(result.html).querySelector('da-diff-deleted').textContent).to.equal('B3');
        expect(textOf(result.html)).to.equal('A localB3B localC');
        expect(stateOf(result.html)).to.deep.include({
          records: [rec(H.S, H.S, 'v3'), rec(H.A, H.A, 'v3'), { group: 'g2' }, rec(H.C, H.C, 'v3')],
          pending: {
            g2: {
              span: [rec(H.B, H.B, 'v1')], proposal: [H.B3], context: { before: [H['A local']], after: [] }, version: 'v3',
            },
          },
        });
        const quiet = await copy({ source: page('<div><p>A</p><p>B3</p><p>C</p></div>'), target: result.html, sourceVersion: 'v3' });
        expect(quiet.html).to.equal(null);
      });
    });

    it('clears an open card when upstream now equals its local side', async () => {
      const card = await conflict();
      const result = await copy({ source: page('<div><p>A local</p><p>B</p><p>C</p></div>'), target: card.html, sourceVersion: 'v3' });
      expect(result.report.counts.needsReview).to.equal(0);
      expect(mainOf(result.html).innerHTML).to.equal('<div><p>A local</p><p>B</p><p>C</p></div>');
      const { records, pending } = stateOf(result.html);
      expect(records[1]).to.deep.equal(rec(H['A local'], H['A local'], 'v3'));
      expect(pending).to.deep.equal({});
    });

    it('reports a conflict it cannot mark once, and records upstream', async () => {
      const target = (await inSync()).replace('<p>B</p>', '<p>B local</p>');
      const source = page('<div><p>A</p></div><div><p>B2</p><p>C</p></div>');
      const result = await copy({ source, target, sourceVersion: 'v2' });
      expect(result.report.outcome).to.equal(OUTCOME.needsReview);
      expect(result.report.groups).to.deep.equal([]);
      expect(result.report.counts.skipped).to.equal(0);
      expect(textOf(result.html)).to.include('B local');
      expect(stateOf(result.html).records.slice(2, 4))
        .to.deep.equal([rec(H.S, null, 'v2'), rec(H.B2, H['B local'], 'v2')]);
      const again = await copy({ source, target: result.html, sourceVersion: 'v2' });
      expect(again.html).to.equal(null);
      expect(again.report.outcome).to.equal(OUTCOME.unchanged);
    });

    it('merges an emptied page that has records, so decided deletions stay out', async () => {
      const target = withState('<div></div>', [rec(H.S), rec(H.A), rec(H.B, null)]);
      const result = await copy({ source: page('<div><p>A</p><p>B</p><p>C</p></div>'), target });
      expect(textOf(result.html)).to.equal('C');
    });

    it('applies an upstream insert between decided deletions and keeps them out', async () => {
      const target = withState('<div><p>A</p><p>D</p></div>', [rec(H.S), rec(H.A), rec(H.B, null), rec(H.C, null), rec(H.D)]);
      const source = page('<div><p>A</p><p>B</p><p>X</p><p>C</p><p>D</p></div>');
      const result = await copy({ source, target, sourceVersion: 'v2' });
      expect(result.report.outcome).to.equal(OUTCOME.written);
      expect(textOf(result.html)).to.equal('AXD');
      expect(stateOf(result.html).records)
        .to.deep.equal([H.S, H.A, null, H.X, null, H.D].map((memo, idx) => rec([H.S, H.A, H.B, H.X, H.C, H.D][idx], memo, 'v2')));
    });

    it('migrates rolloutbase and rejected hashes, and drops the old rows', async () => {
      const target = page(BASE, {
        rolloutbase: formatRolloutBase(PATH, [H.S, H.A, H.B, H.C]),
        rejectedhashes: `${H.X},aaaaaaaaaaaa`,
        acceptedhashes: 'bbbbbbbbbbbb',
      });
      const result = await copy({ source: page('<div><p>A</p><p>X</p><p>B2</p><p>C</p></div>'), target });
      expect(textOf(result.html)).to.equal('AB2C');
      expect(stateOf(result.html).records)
        .to.deep.equal([rec(H.S), rec(H.A), rec(H.X, null), rec(H.B2), rec(H.C)]);
      const metadata = metadataOf(result.html);
      expect(metadata.rolloutbase).to.equal(undefined);
      expect(metadata.acceptedhashes).to.equal(undefined);
      expect(metadata.rejectedhashes.text).to.equal('aaaaaaaaaaaa');
    });

    it('loads the base content of a card from the version its records reference, once', async () => {
      const calls = [];
      const result = await conflict({
        loadVersionHtml: async (id) => {
          calls.push(id);
          return page(BASE);
        },
      });
      expect(calls).to.deep.equal(['v1']);
      expect(result.report.baselineContent).to.equal('embedded');
      expect(result.html).to.match(/<da-diff-base[^>]*><p>A<\/p><\/da-diff-base>/);
      const without = await conflict();
      expect(without.report.baselineContent).to.equal('missing');
    });

    it('loads no version without a new card, and reports a version it cannot read', async () => {
      const calls = [];
      const load = (value) => async (id) => {
        calls.push(id);
        if (value instanceof Error) throw value;
        return value;
      };
      const clean = await copy({
        source: page('<div><p>A</p><p>B2</p><p>C</p></div>'), target: await inSync(), loadVersionHtml: load(page(BASE)),
      });
      expect(clean.report.baselineContent).to.equal('n/a');
      expect(calls).to.deep.equal([]);
      const failed = await conflict({ loadVersionHtml: load(new Error('gone')) });
      expect(failed.report.baselineContent).to.equal('failed');
      expect(failed.report.outcome).to.equal(OUTCOME.needsReview);
      expect(failed.html).to.not.include('da-diff-base');
      expect((await conflict({ loadVersionHtml: load('  ') })).report.baselineContent).to.equal('missing');
      expect((await conflict({ loadVersionHtml: load(page('<div><p>Other</p></div>')) })).report.baselineContent)
        .to.equal('missing');
      const lossy = new MergeEngine(dom, { ...adapter, canonicalize: (html) => adapter.canonicalize(html).replace('Lost', '') });
      const target = (await inSync()).replace('<p>A</p>', '<p>A local</p>');
      const lost = await lossy.applyCopy({
        path: PATH,
        ...hashing,
        source: UPSTREAM,
        target,
        loadVersionHtml: async () => page('<div><p>Lost</p></div>'),
      });
      expect(lost.report.baselineContent).to.equal('failed');
    });

    it('leaves the sync state alone for a snapshot', async () => {
      const target = (await inSync()).replace('<p>A</p>', '<p>A local</p>');
      const before = metadataOf(target).syncstate.text;
      const source = page('<div><p>A2</p><p>B</p><p>C</p></div>');
      const merged = await copy({ source, target, sourcePath: SNAPSHOT });
      expect(metadataOf(merged.html).syncstate.text).to.equal(before);
      const forked = await copy({ source: target, path: SNAPSHOT, behavior: 'overwrite' });
      expect(metadataOf(forked.html).syncstate.text).to.equal(before);
    });
  });

  describe('version refs', () => {
    const tableOf = (html) => metadataOf(html).syncstate.text.split('|')[2];
    const refsOf = (html) => metadataOf(html).syncstate.text.split('|').slice(3).join('|');

    it('points every record whose unit upstream still has at the current version', async () => {
      let html = (await inSync()).replace('<p>C</p>', '<p>C</p><p>X</p>');
      const sources = ['<p>A2</p><p>B</p><p>C</p>', '<p>A2</p><p>B2</p><p>C</p>', '<p>A2</p><p>B2</p><p>C2</p>'];
      await sources.reduce(async (previous, main, idx) => {
        await previous;
        const result = await copy({ source: page(`<div>${main}</div>`), target: html, sourceVersion: `v${idx + 2}` });
        html = result.html;
      }, Promise.resolve());
      expect(tableOf(html)).to.equal('v4');
      expect(refsOf(html)).to.not.include('@');
      expect(textOf(html)).to.equal('A2B2C2X');
      expect(stateOf(html).records)
        .to.deep.equal([H.S, H.A2, H.B2, H.C2].map((h) => rec(h, h, 'v4')));
    });

    it('points an open card at the current version only where upstream still has its units', async () => {
      const card = await conflict();
      const result = await copy({ source: page('<div><p>A2</p><p>X</p><p>B</p><p>C2</p></div>'), target: card.html, sourceVersion: 'v3' });
      expect(stateOf(result.html)).to.deep.include({
        records: [rec(H.S, H.S, 'v3'), { group: 'g1' }, rec(H.B, H.B, 'v3'), rec(H.C2, H.C2, 'v3')],
        pending: { g1: { span: [rec(H.A, H.A, 'v1')], proposal: [H.A2, H.X], version: 'v3' } },
      });
      const a = 'aaaaaaaaaaaa';
      const b = 'bbbbbbbbbbbb';
      const c = 'cccccccccccc';
      const state = {
        path: PATH,
        records: [rec(a, a, 'v1'), { group: 'g1' }, { group: 'g2' }],
        pending: {
          g1: { span: [rec(a, b, 'v1'), rec(b, b, 'v1')], proposal: [c], version: 'v2' },
          g2: { span: [rec(b, b, 'v1')], proposal: [a, b], version: 'v2' },
        },
      };
      expect(parseSyncState(formatSyncState(state, { upstream: [a, c], version: 'v3' }), PATH))
        .to.deep.equal({
          path: PATH,
          records: [rec(a, a, 'v3'), { group: 'g1' }, { group: 'g2' }],
          pending: {
            g1: { span: [rec(a, b, 'v3'), rec(b, b, 'v1')], proposal: [c], version: 'v3' },
            g2: { span: [rec(b, b, 'v1')], proposal: [a, b], version: 'v2' },
          },
        });
      expect(formatSyncState(state, { upstream: [a, c] })).to.equal(formatSyncState(state));
    });

    it('writes nothing for an unchanged rollout, whatever the version', async () => {
      const applied = await copy({ source: page('<div><p>A2</p><p>B</p><p>C</p></div>'), target: await inSync(), sourceVersion: 'v2' });
      expect(tableOf(applied.html)).to.equal('v2');
      const same = await copy({ source: page('<div><p>A2</p><p>B</p><p>C</p></div>'), target: applied.html, sourceVersion: 'v3' });
      expect(same.html).to.equal(null);
      const quiet = await copy({ source: page(BASE), target: await inSync(), sourceVersion: 'v2' });
      expect(quiet.html).to.equal(null);
    });

    it('keeps the version refs without a source version', async () => {
      const target = (await inSync()).replace('<p>B</p>', '<p>B local</p>');
      const result = await copy({ source: page('<div><p>A2</p><p>B</p><p>C</p></div>'), target });
      expect(stateOf(result.html).records).to.deep.equal([
        rec(H.S, H.S, 'v1'), rec(H.A2, H.A2, ''), rec(H.B, H.B, 'v1'), rec(H.C, H.C, 'v1'),
      ]);
    });

    it('loads the base content of a new card from the current version it points at', async () => {
      const edited = (await inSync()).replace('<p>C</p>', '<p>C</p><p>X</p>');
      const applied = await copy({ source: page('<div><p>A</p><p>B2</p><p>C</p></div>'), target: edited, sourceVersion: 'v2' });
      const target = applied.html.replace('<p>A</p>', '<p>A local</p>');
      const calls = [];
      const result = await copy({
        source: page('<div><p>A2</p><p>X</p><p>B2</p><p>C</p></div>'),
        target,
        sourceVersion: 'v3',
        loadVersionHtml: async (id) => {
          calls.push(id);
          return page('<div><p>A</p><p>B2</p><p>C</p></div>');
        },
      });
      expect(calls).to.deep.equal(['v2']);
      expect(result.report.baselineContent).to.equal('embedded');
      expect(result.html).to.match(/<da-diff-base[^>]*><p>A<\/p><\/da-diff-base>/);
    });

    it('points the records of a recording merge at the current version', async () => {
      const source = page('<div><p>Intro</p><p>Up</p></div>');
      const first = await copy({
        source, target: page('<div><p>Intro</p><p>Mine</p></div>'), behavior: 'merge', recordBaseline: true, sourceVersion: 'v1',
      });
      const preserved = resolve(first.html, 'g1', CHOICE.mine);
      const next = await copy({
        source: page('<div><p>Intro</p><p>Up</p><p>New</p></div>'), target: preserved, behavior: 'merge', recordBaseline: true, sourceVersion: 'v2',
      });
      expect(tableOf(next.html)).to.equal('v2');
    });
  });

  describe('other behaviors', () => {
    const upstream = (version) => [H.S, H.A, H.B, H.C].map((h) => rec(h, h, version));

    it('records upstream for overwrite and create-only when opted in', async () => {
      const over = await copy({
        source: page(BASE), target: page('<div><p>Old</p></div>'), behavior: 'overwrite', recordBaseline: true, sourceVersion: 'v1',
      });
      expect(stateOf(over.html).records).to.deep.equal(upstream('v1'));
      const created = await copy({
        source: page(BASE), behavior: 'create-only', recordBaseline: true, sourceVersion: 'v1',
      });
      expect(stateOf(created.html).records).to.deep.equal(upstream('v1'));
      const plain = await copy({ source: page(BASE), behavior: 'overwrite' });
      expect(plain.html).to.not.include(SYNC_STATE_KEY);
    });

    it('marks a page in sync with upstream for every unit, differences undecided', async () => {
      const result = await v2Merge.markInSync({
        source: page(BASE), target: page('<div><p>A local</p></div>'), path: PATH, ...hashing, sourceVersion: 'v1',
      });
      expect(result.sync).to.equal('marked');
      expect(stateOf(result.html).records).to.deep.equal(upstream('v1'));
      const again = await v2Merge.markInSync({
        source: page(BASE), target: result.html, path: PATH, ...hashing,
      });
      expect(again.sync).to.equal('in-sync');
    });

    describe('merge', () => {
      const source = page('<div><p>Intro</p><p>Up</p></div>');
      const target = page('<div><p>Intro</p><p>Mine</p></div>');

      it('remembers a preserved pair and writes the sync point', async () => {
        const first = await copy({
          source, target, behavior: 'merge', recordBaseline: true, sourceVersion: 'v1',
        });
        const { records, pending } = stateOf(first.html);
        expect(records).to.deep.equal([rec(H.S, H.S, 'v1'), rec(H.Intro, H.Intro, 'v1'), { group: 'g1' }]);
        expect(pending.g1.proposal).to.deep.equal([H.Up]);
        const preserved = resolve(first.html, 'g1', CHOICE.mine);
        expect(stateOf(preserved).records[2]).to.deep.equal(rec(H.Up, H.Mine, 'v1'));
        const next = await copy({
          source, target: preserved, behavior: 'merge', recordBaseline: true, sourceVersion: 'v2',
        });
        expect(next.report.counts.needsReview).to.equal(0);
        expect(stateOf(next.html ?? preserved).records[2]).to.deep.equal(rec(H.Up, H.Mine, 'v2'));
      });

      it('remembers a rejected upstream unit', async () => {
        const added = page('<div><p>Intro</p><p>New</p></div>');
        const first = await copy({
          source: added, target: page('<div><p>Intro</p></div>'), behavior: 'merge', recordBaseline: true,
        });
        const rejected = resolve(first.html, 'g1', CHOICE.mine);
        expect(stateOf(rejected).records[2]).to.deep.equal(rec(H.New, null));
        const next = await copy({ source: added, target: rejected, behavior: 'merge' });
        expect(next.report.counts.needsReview).to.equal(0);
        expect(textOf(next.html ?? rejected)).to.not.include('New');
      });

      it('removes the sync state when not opted in', async () => {
        const stored = withState('<div><p>Intro</p><p>Mine</p></div>', [rec(H.S), rec(H.Intro)]);
        const result = await copy({ source, target: stored, behavior: 'merge' });
        expect(result.html).to.not.include(SYNC_STATE_KEY);
      });

      describe('a card with only a local side', () => {
        const merge = (html) => copy({
          source: page('<div><p>A</p><p>B</p></div>'),
          target: html,
          behavior: 'merge',
          recordBaseline: true,
          sourceVersion: 'v1',
        });
        const units = {
          paragraph: '<p>X</p>',
          block: '<div class="note"><div><div>X</div></div></div>',
          'block group': '<div class="block-group-start"><div><div>start</div></div></div><p>X</p><div class="block-group-end"><div><div>end</div></div></div>',
        };

        Object.entries(units).forEach(([name, local]) => {
          it(`gets a placeholder, so a preserved local-only ${name} is not offered again`, async () => {
            const first = await merge(page(`<div>${local}<p>A</p><p>B</p></div>`));
            const [{ id }, ...others] = first.report.groups;
            expect(others).to.deep.equal([]);
            const { records, pending } = stateOf(first.html);
            expect(records.findIndex(({ group }) => group === id)).to.equal(1);
            expect(pending[id]).to.deep.include({ span: [], proposal: [], version: 'v1' });
            const committed = commit(resolveOnly(first.html, id, CHOICE.mine));
            expect(committed.committed).to.deep.equal([id]);
            const again = await merge(committed.html);
            expect(again.report.counts.needsReview).to.equal(0);
            expect(textOf(again.html ?? committed.html)).to.include('X');
          });
        });

        it('records the local-only unit at its position, and nothing once it is accepted away', async () => {
          const first = await merge(page('<div><p>X</p><p>A</p><p>B</p></div>'));
          expect(stateOf(first.html)).to.deep.include({
            records: [rec(H.S, H.S, 'v1'), { group: 'g1' }, rec(H.A, H.A, 'v1'), rec(H.B, H.B, 'v1')],
            pending: { g1: { span: [], proposal: [], version: 'v1' } },
          });
          const preserved = commit(resolveOnly(first.html, 'g1', CHOICE.mine));
          expect(stateOf(preserved.html).records[1]).to.deep.equal(rec(null, H.X));
          const accepted = commit(resolveOnly(first.html, 'g1', CHOICE.source));
          expect(accepted.committed).to.deep.equal(['g1']);
          expect(textOf(accepted.html)).to.not.include('X');
          expect(stateOf(accepted.html).records)
            .to.deep.equal([rec(H.S, H.S, 'v1'), rec(H.A, H.A, 'v1'), rec(H.B, H.B, 'v1')]);
          const again = await merge(accepted.html);
          expect(again.html).to.equal(null);
          expect(again.report.counts.needsReview).to.equal(0);
        });
      });
    });
  });

  describe('resolve and commit', () => {
    const rest = (records) => [rec(H.S, H.S, 'v2'), ...records, rec(H.B, H.B, 'v2'), rec(H.C, H.C, 'v2')];
    const decide = async (choice, edit = (html) => html) => {
      const resolved = edit(resolveOnly((await conflict()).html, 'g1', choice));
      return { resolved, ...commit(resolved) };
    };

    it('changes content only when a card is resolved: the placeholder and its entry stay', async () => {
      const card = await conflict();
      const before = stateOf(card.html);
      await Promise.all(Object.values(CHOICE).map(async (choice) => {
        const resolved = resolveOnly(card.html, 'g1', choice);
        expect(v2Merge.diffSummary(resolved).groups, choice).to.deep.equal([]);
        expect(stateOf(resolved), choice).to.deep.equal(before);
        expect(metadataOf(resolved), choice).to.not.have.property('acceptedhashes');
        expect(metadataOf(resolved), choice).to.not.have.property('rejectedhashes');
      }));
    });

    it('records Accept as inherited (p, p)', async () => {
      const { html, committed, pending } = await decide(CHOICE.source);
      expect(committed).to.deep.equal(['g1']);
      expect(pending).to.deep.equal([]);
      expect(textOf(html)).to.equal('A2XBC');
      expect(stateOf(html)).to.deep.include({
        records: rest([rec(H.A2, H.A2, 'v2'), rec(H.X, H.X, 'v2')]), pending: {},
      });
    });

    it('records Preserve as kept against upstream (p, l)', async () => {
      const { html } = await decide(CHOICE.mine);
      expect(textOf(html)).to.equal('A localBC');
      expect(stateOf(html).records)
        .to.deep.equal(rest([rec(H.A2, H['A local'], 'v2'), rec(H.X, null, 'v2')]));
    });

    it('records the final content after Keep Both, whatever the author clicked', async () => {
      const both = await decide(CHOICE.both);
      expect(stateOf(both.html).records).to.deep
        .equal(rest([rec(H.A2, H.A2, 'v2'), rec(H.X, H.X, 'v2'), rec(null, H['A local'])]));
      const final = await unit('<p>A final</p>');
      const edited = await decide(CHOICE.both, (html) => html.replace('<p>A2</p><p>X</p><p>A local</p>', '<p>A final</p>'));
      expect(textOf(edited.html)).to.equal('A finalBC');
      expect(stateOf(edited.html).records)
        .to.deep.equal(rest([rec(H.A2, final, 'v2'), rec(H.X, null, 'v2')]));
      const again = await copy({ source: UPSTREAM, target: edited.html, sourceVersion: 'v2' });
      expect(again.html).to.equal(null);
      expect(again.report.outcome).to.equal(OUTCOME.unchanged);
      const accepted = await decide(CHOICE.source, (html) => html.replace('<p>A2</p>', '<p>A final</p>'));
      expect(stateOf(accepted.html).records)
        .to.deep.equal(rest([rec(H.A2, final, 'v2'), rec(H.X, H.X, 'v2')]));
    });

    it('records Keep Neither as a decided deletion (p, -)', async () => {
      const { html } = await decide(CHOICE.neither);
      expect(textOf(html)).to.equal('BC');
      expect(stateOf(html).records)
        .to.deep.equal(rest([rec(H.A2, null, 'v2'), rec(H.X, null, 'v2')]));
      expect(metadataOf(html).syncstate.text).to.include(`|v2|${H.S};${H.A2}:-;${H.X}:-;`);
    });

    it('drops the span of a removed card the page deleted, and records a kept unit as local-only', async () => {
      const target = (await inSync()).replace('<p>B</p>', '<p>B local</p>');
      const source = page('<div><p>A</p><p>C</p><p>D</p></div>');
      const card = await copy({ source, target, sourceVersion: 'v2' });
      expect(card.report.groups[0].kinds).to.deep.equal(['removed']);
      expect(stateOf(card.html).pending.g1).to.deep.equal({ span: [rec(H.B, H.B, 'v1')], proposal: [], version: 'v2' });
      const [s, a, c, d] = [H.S, H.A, H.C, H.D].map((h) => rec(h, h, 'v2'));
      const accepted = resolve(card.html, 'g1', CHOICE.source);
      expect(textOf(accepted)).to.equal('ACD');
      expect(stateOf(accepted)).to.deep.include({ records: [s, a, c, d], pending: {} });
      const kept = resolve(card.html, 'g1', CHOICE.mine);
      expect(textOf(kept)).to.equal('AB localCD');
      expect(stateOf(kept).records).to.deep.equal([s, a, rec(null, H['B local']), c, d]);
      const again = await copy({ source, target: kept, sourceVersion: 'v2' });
      expect(again.report.counts.needsReview).to.equal(0);
      expect(textOf(again.html ?? kept)).to.equal('AB localCD');
    });

    const agendaBesidePreservedSection = async (count) => {
      const intro = '<div><p>Title</p><p>Doors at 8</p><p>Register</p><p>Agenda</p></div>';
      const program = `<div><p>Program</p>${'<p>Keynote</p>'.repeat(count)}</div>`;
      const faq = '<div><p>FAQ</p><p>Bring a ticket</p></div>';
      const transit = '<div><p>Transit</p><p>Take the train</p><p>Accessible entrance</p></div>';
      const baseline = page(intro + program + faq + transit);
      const first = await copy({ source: baseline, target: baseline, sourceVersion: 'v1' });
      const removed = await copy({
        source: page(intro.replace('Register', 'Register Thursday') + faq + transit),
        target: first.html.replace('Register', 'Register Friday')
          .replace('<p>Program</p>', '<p>Sydney program</p>'),
        sourceVersion: 'v2',
      });
      expect(removed.report.groups).to.have.length(1);
      const kept = resolve(removed.html, removed.report.groups[0].id, CHOICE.mine)
        .replace('<p>Take the train</p>', '<p>Take the tram</p>');
      const nextIntro = intro.replace('Register', 'Register Thursday')
        .replace('<p>Doors at 8</p>', '<p>Doors at 7</p><p>Collect a badge</p>');
      const nextFaq = faq.replace('<p>Bring a ticket</p>', '<p>Bring ID</p>');
      const next = await copy({
        source: page(nextIntro + nextFaq),
        target: kept.replace('<p>Doors at 8</p>', '<p>Doors at 9</p>')
          .replace('<p>FAQ</p>', '<p>Sydney FAQ</p>'),
        sourceVersion: 'v3',
      });
      expect(next.report.groups).to.have.length(1);
      const finalIntro = nextIntro.replace('<p>Agenda</p>', '<p>Browse the agenda</p><p>Download the schedule</p>');
      const finalFaq = nextFaq.replace('<p>FAQ</p>', '<p>Prepare for Summit</p><p>Allow time for security</p>');
      const source = page(finalIntro + finalFaq);
      const agenda = await copy({
        source,
        target: next.html.replace('<p>Agenda</p>', '<p>Sydney agenda</p>'),
        sourceVersion: 'v4',
      });
      expect(agenda.report.groups).to.have.length(2);
      return { agenda, source };
    };

    [1, 2].forEach((count) => {
      it(`records an agenda decision beside a preserved section (${count} keynote units)`, async () => {
        const { agenda, source } = await agendaBesidePreservedSection(count);
        const keynote = await unit('<p>Keynote</p>');
        const [doors, schedule] = agenda.report.groups;
        const keynoteRecords = stateOf(agenda.html).records.filter(({ memo }) => memo === keynote);
        expect(keynoteRecords).to.have.length(count);
        const accepted = resolveOnly(agenda.html, schedule.id, CHOICE.source);
        const resolved = resolveOnly(accepted, doors.id, CHOICE.mine);
        expect(v2Merge.diffSummary(resolved).groups).to.deep.equal([]);
        const result = commit(resolved);
        expect(result.pending).to.deep.equal([]);
        expect(result.committed).to.deep.equal([doors.id, schedule.id]);
        expect([...mainOf(result.html).querySelectorAll('p')]
          .filter(({ textContent }) => textContent === 'Keynote')).to.have.length(count);
        const repeat = await copy({ source, target: result.html, sourceVersion: 'v4' });
        expect(repeat.report.groups).to.deep.equal([]);
        expect(repeat.report.outcome).to.equal(OUTCOME.unchanged);
      });
    });

    it('keeps moved local-only records when their original range is replaced', async () => {
      const units = ['L', 'M', 'N'];
      const hashes = await Promise.all(units.map((text) => unit(`<p>${text}</p>`)));
      const local = hashes.map((hash) => rec(null, hash));
      const target = withState(
        '<div><p>A</p><p>B</p><p>C</p><p>D</p><p>L</p><p>M</p><p>N</p></div>',
        [rec(H.S), rec(H.A), rec(H.B), ...local, rec(H.C), rec(H.D)],
      );
      const result = await copy({
        source: page('<div><p>A</p><p>X</p><p>D</p><p>E</p></div><div><p>F</p></div>'),
        sourceVersion: 'v2',
        target,
      });
      expect(textOf(result.html)).to.equal('AXDLMN');
      const memos = stateOf(result.html).records.map(({ memo }) => memo);
      expect(memos.filter((memo) => hashes.includes(memo))).to.deep.equal(hashes);
    });

    it('leaves an entry pending when the author also deleted a neighbor, and offers it again', async () => {
      const card = await conflict();
      const resolved = resolveOnly(card.html, 'g1', CHOICE.neither).replace('<p>B</p>', '');
      expect(textOf(resolved)).to.equal('C');
      const result = commit(resolved);
      expect(result).to.deep.equal({
        committed: [], pending: [{ group: 'g1', reason: COMMIT_REASON.neighborChanged }], html: null,
      });
      const next = await copy({ source: UPSTREAM, target: resolved, sourceVersion: 'v2' });
      expect(next.report.groups).to.have.length(1);
    });

    it('leaves the entry pending when the author replaces its neighbors during review, and loses nothing', async () => {
      const synced = page('<div><p>A</p><p>B</p><p>C</p><p>D</p></div>');
      const UP = page('<div><p>A2</p><p>X</p><p>B</p><p>C</p><p>D</p></div>');
      const first = await copy({ source: synced, target: synced, sourceVersion: 'v1' });
      const card = await copy({ source: UP, target: first.html.replace('<p>A</p>', '<p>A local</p>'), sourceVersion: 'v2' });
      expect(card.report.groups).to.have.length(1);
      const edited = card.html.replace('<p>B</p><p>C</p>', '<p>A2</p>');
      const renewed = await copy({ source: UP, target: edited, sourceVersion: 'v2' });
      const [{ id }] = renewed.report.groups;
      expect(stateOf(renewed.html ?? edited).pending[id]).to.not.have.property('context');
      const resolved = resolveOnly(renewed.html ?? edited, id, CHOICE.neither);
      expect(textOf(resolved)).to.equal('A2D');
      expect(commit(resolved)).to.deep.equal({
        committed: [], pending: [{ group: id, reason: COMMIT_REASON.neighborChanged }], html: null,
      });
      const next = await copy({ source: page('<div><p>A3</p><p>X</p><p>B</p><p>C</p><p>D</p></div>'), target: resolved, sourceVersion: 'v3' });
      expect(next.report.counts.needsReview).to.be.above(0);
      expect(textOf(next.html ?? resolved)).to.include('A2');
      expect(textOf(v2Merge.resolveAllHtml(next.html ?? resolved, CHOICE.mine, hashing))).to.equal('A2D');
    });

    describe('with edited neighbors', () => {
      const UP = page('<div><p>A</p><p>B2</p><p>New</p><p>C</p></div>');
      const card = async () => {
        const target = (await inSync()).replace('<p>A</p><p>B</p><p>C</p>', '<p>A local</p><p>B local</p><p>C local</p>');
        const result = await copy({ source: UP, target, sourceVersion: 'v2' });
        expect(result.report.groups).to.have.length(1);
        expect(stateOf(result.html).records)
          .to.deep.equal([rec(H.S, H.S, 'v2'), rec(H.A, H.A, 'v2'), { group: 'g1' }, rec(H.C, H.C, 'v2')]);
        expect(stateOf(result.html).pending.g1.context)
          .to.deep.equal({ before: [H['A local']], after: [H['C local']] });
        return result.html;
      };
      const around = (...records) => [rec(H.S, H.S, 'v2'), rec(H.A, H.A, 'v2'), ...records, rec(H.C, H.C, 'v2')];

      it('records Preserve as (p, l) and keeps the neighbors as local edits', async () => {
        const preserved = commit(resolveOnly(await card(), 'g1', CHOICE.mine));
        expect(preserved.committed).to.deep.equal(['g1']);
        expect(preserved.pending).to.deep.equal([]);
        expect(textOf(preserved.html)).to.equal('A localB localC local');
        expect(stateOf(preserved.html)).to.deep.include({
          records: around(rec(H.B2, H['B local'], 'v2'), rec(H.New, null, 'v2')), pending: {},
        });
        const again = await copy({ source: UP, target: preserved.html, sourceVersion: 'v2' });
        expect(again.html).to.equal(null);
        expect(again.report.counts.needsReview).to.equal(0);
      });

      it('records Keep Both merged into one unit as (p, final)', async () => {
        const final = await unit('<p>B final</p>');
        const both = resolveOnly(await card(), 'g1', CHOICE.both);
        expect(textOf(both)).to.equal('A localB2NewB localC local');
        const result = commit(both.replace('<p>B2</p><p>New</p><p>B local</p>', '<p>B final</p>'));
        expect(result.committed).to.deep.equal(['g1']);
        expect(stateOf(result.html).records)
          .to.deep.equal(around(rec(H.B2, final, 'v2'), rec(H.New, null, 'v2')));
      });

      it('leaves the entry pending when the author deletes a neighbor during review', async () => {
        const preserved = resolveOnly(await card(), 'g1', CHOICE.mine);
        ['<p>A local</p>', '<p>C local</p>'].forEach((neighbor) => {
          expect(commit(preserved.replace(neighbor, ''))).to.deep.equal({
            committed: [], pending: [{ group: 'g1', reason: COMMIT_REASON.neighborChanged }], html: null,
          });
        });
      });

      it('leaves the entry pending when the author inserts a unit beside a neighbor', async () => {
        const preserved = resolveOnly(await card(), 'g1', CHOICE.mine);
        [
          preserved.replace('<p>A local</p>', '<p>X</p><p>A local</p>'),
          preserved.replace('<p>C local</p>', '<p>C local</p><p>X</p>'),
        ].forEach((html) => expect(commit(html)).to.deep.equal({
          committed: [], pending: [{ group: 'g1', reason: COMMIT_REASON.neighborChanged }], html: null,
        }));
      });

      it('takes a unit inserted next to the region into the region', async () => {
        const preserved = resolveOnly(await card(), 'g1', CHOICE.mine);
        const after = commit(preserved.replace('<p>B local</p>', '<p>B local</p><p>X</p>'));
        expect(after.committed).to.deep.equal(['g1']);
        expect(stateOf(after.html).records)
          .to.deep.equal(around(rec(H.B2, H['B local'], 'v2'), rec(H.New, H.X, 'v2')));
        const before = commit(preserved.replace('<p>B local</p>', '<p>X</p><p>B local</p>'));
        expect(before.committed).to.deep.equal(['g1']);
        expect(stateOf(before.html).records)
          .to.deep.equal(around(rec(H.B2, H.X, 'v2'), rec(H.New, H['B local'], 'v2')));
        await Promise.all([after.html, before.html].map(async (html) => {
          const again = await copy({ source: UP, target: html, sourceVersion: 'v2' });
          expect(again.report.counts.needsReview).to.equal(0);
          expect(textOf(again.html ?? html)).to.equal(textOf(html));
        }));
      });
    });

    describe('with a neighbor edited before the rollout', () => {
      const UP = page('<div><p>A2</p><p>New</p><p>B</p><p>C</p></div>');
      const card = async () => {
        const target = (await inSync()).replace('<p>A</p><p>B</p>', '<p>A local</p><p>B local</p>');
        const result = await copy({ source: UP, target, sourceVersion: 'v2' });
        expect(result.report.groups).to.have.length(1);
        expect(stateOf(result.html).pending.g1.context).to.deep.equal({ before: [], after: [H['B local']] });
        return result.html;
      };

      it('commits the region and keeps the neighbor record when the neighbor is untouched', async () => {
        const result = commit(resolveOnly(await card(), 'g1', CHOICE.neither));
        expect(result.committed).to.deep.equal(['g1']);
        expect(textOf(result.html)).to.equal('B localC');
        expect(stateOf(result.html)).to.deep.include({
          records: [rec(H.S, H.S, 'v2'), rec(H.A2, null, 'v2'), rec(H.New, null, 'v2'), rec(H.B, H.B, 'v2'), rec(H.C, H.C, 'v2')],
          pending: {},
        });
      });

      it('leaves the entry pending when the author edits the neighbor during review, and loses nothing', async () => {
        const resolved = resolveOnly(await card(), 'g1', CHOICE.neither).replace('<p>B local</p>', '<p>A2</p>');
        expect(textOf(resolved)).to.equal('A2C');
        expect(commit(resolved)).to.deep.equal({
          committed: [], pending: [{ group: 'g1', reason: COMMIT_REASON.neighborChanged }], html: null,
        });
        const next = await copy({ source: page('<div><p>A3</p><p>New</p><p>B</p><p>C</p></div>'), target: resolved, sourceVersion: 'v3' });
        expect(next.report.counts.needsReview).to.equal(1);
        expect(textOf(next.html)).to.include('A2');
        expect(textOf(v2Merge.resolveAllHtml(next.html, CHOICE.mine, hashing))).to.equal('A2C');
      });
    });

    describe('with cards still open', () => {
      it('commits only the resolved cards', async () => {
        const target = (await inSync()).replace('<p>A</p>', '<p>A local</p>').replace('<p>C</p>', '<p>C local</p>');
        const cards = await copy({ source: page('<div><p>A2</p><p>X</p><p>B</p><p>C2</p><p>New</p></div>'), target, sourceVersion: 'v2' });
        expect(cards.report.groups.map(({ id }) => id)).to.deep.equal(['g1', 'g2']);
        const result = commit(resolveOnly(cards.html, 'g1', CHOICE.mine));
        expect(result.committed).to.deep.equal(['g1']);
        expect(result.pending).to.deep.equal([{ group: 'g2', reason: COMMIT_REASON.open }]);
        const { records, pending } = stateOf(result.html);
        const C2 = await unit('<p>C2</p>');
        expect(records).to.deep.equal([rec(H.S, H.S, 'v2'), rec(H.A2, H['A local'], 'v2'), rec(H.X, null, 'v2'), rec(H.B, H.B, 'v2'), { group: 'g2' }]);
        expect(pending).to.deep.equal({ g2: { span: [rec(H.C, H.C, 'v1')], proposal: [C2, H.New], version: 'v2' } });
        expect(v2Merge.diffSummary(result.html).groups.map(({ id }) => id)).to.deep.equal(['g2']);
      });

      it('leaves a resolved card pending while an open card shares its region', async () => {
        const adjacent = { html: await adjacentCards() };
        expect(v2Merge.diffSummary(adjacent.html).groups.map(({ id }) => id)).to.deep.equal(['g1', 'g2']);
        const result = commit(resolveOnly(adjacent.html, 'g1', CHOICE.mine));
        expect(result).to.deep.equal({
          committed: [],
          pending: [
            { group: 'g1', reason: COMMIT_REASON.openNeighbor },
            { group: 'g2', reason: COMMIT_REASON.open },
          ],
          html: null,
        });
        const both = commit(resolveOnly(resolveOnly(adjacent.html, 'g1', CHOICE.mine), 'g2', CHOICE.source));
        expect(both.committed).to.deep.equal(['g1', 'g2']);
        expect(stateOf(both.html).records).to.deep.equal([
          rec(H.S, H.S, 'v2'), rec(H.A2, H['A local'], 'v2'), rec(H.B2, H.B2, 'v2'), rec(H.C, H.C, 'v2'),
        ]);
      });
    });

    describe('never committed', () => {
      it('converges at the next rollout when the page now equals upstream', async () => {
        const accepted = resolveOnly((await conflict()).html, 'g1', CHOICE.source);
        const next = await copy({ source: UPSTREAM, target: accepted, sourceVersion: 'v2' });
        expect(next.report.counts.needsReview).to.equal(0);
        expect(next.report.outcome).to.equal(OUTCOME.written);
        expect(textOf(next.html)).to.equal('A2XBC');
        expect(stateOf(next.html)).to.deep.include({
          records: [H.S, H.A2, H.X, H.B, H.C].map((h) => rec(h, h, 'v2')), pending: {},
        });
      });

      it('offers the card again otherwise', async () => {
        const preserved = resolveOnly((await conflict()).html, 'g1', CHOICE.mine);
        const next = await copy({ source: UPSTREAM, target: preserved, sourceVersion: 'v2' });
        expect(next.report.groups.map(({ reason }) => reason)).to.deep.equal([REASON.bothChanged]);
        expect(mainOf(next.html).querySelector('[da-diff-added]').textContent).to.equal('A local');
        const { records, pending } = stateOf(next.html);
        expect(records[1]).to.deep.equal({ group: 'g1' });
        expect(pending.g1).to.deep.equal({ span: [rec(H.A, H.A, 'v1')], proposal: [H.A2, H.X], version: 'v2' });
      });
    });

    it('writes every commit in one metadata transaction', async () => {
      const target = (await inSync()).replace('<p>A</p>', '<p>A local</p>').replace('<p>C</p>', '<p>C local</p>');
      const cards = await copy({ source: page('<div><p>A2</p><p>X</p><p>B</p><p>C2</p><p>New</p></div>'), target, sourceVersion: 'v2' });
      const resolved = v2Merge.resolveAllHtml(cards.html, CHOICE.mine, hashing);
      const { state, metadata } = adapter.aem2doc(resolved);
      const writes = [];
      metadata.observe(() => writes.push('write'));
      const transact = spy((write) => metadata.doc.transact(write));
      const result = v2Merge.commitReview({
        state, metadata, transact, ...hashing,
      });
      expect(result).to.deep.equal({ committed: ['g1', 'g2'], pending: [] });
      expect(transact.calls).to.equal(1);
      expect(writes).to.have.length(1);
      expect(parseSyncState(metadata.get(SYNC_STATE_KEY)).pending).to.deep.equal({});
      expect(v2Merge.commitReview({ doc: state.doc, metadata, transact }))
        .to.deep.equal({ committed: [], pending: [] });
      expect(transact.calls).to.equal(1);
    });

    it('pairs section breaks only with equal breaks, and content by position', () => {
      const [a, b, s, t, l] = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', '111111111111', '222222222222', 'cccccccccccc'];
      const state = {
        path: PATH,
        records: [rec(a), { group: 'g1' }],
        pending: { g1: { span: [rec(b)], proposal: [s, b, t], version: 'v2' } },
      };
      const result = commitRecords(state, [a, l, s], { breaks: new Set([s, t]) });
      expect(result.committed).to.deep.equal(['g1']);
      expect(result.state.records).to.deep.equal([
        rec(a), rec(b, l, 'v2'), rec(s, s, 'v2'), rec(t, null, 'v2'),
      ]);
      expect(result.state.pending).to.deep.equal({});
    });

    it('leaves resolved cards pending when an edited record lies between them', () => {
      const [a, b, c, x, y, z] = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', '111111111111', '222222222222', '333333333333'];
      const state = {
        path: PATH,
        records: [{ group: 'g1' }, rec(b), { group: 'g2' }],
        pending: {
          g1: { span: [rec(a)], proposal: [x], version: 'v2' },
          g2: { span: [rec(c)], proposal: [y], version: 'v2' },
        },
      };
      const result = commitRecords(state, [x, z, y, a]);
      expect(result.committed).to.deep.equal([]);
      expect(result.pending).to.deep.equal(['g1', 'g2']
        .map((group) => ({ group, reason: COMMIT_REASON.neighborChanged })));
      expect(result.state).to.deep.equal(state);
    });

    it('commits nothing on a page without a sync state', async () => {
      const html = page('<div><p>A</p></div>', { acceptedhashes: 'aaaaaaaaaaaa' });
      expect(commit(html)).to.deep.equal({ committed: [], pending: [], html: null });
      const { state } = adapter.aem2doc(html);
      expect(v2Merge.commitReview({ state, metadata: new Map() }))
        .to.deep.equal({ committed: [], pending: [] });
      expect(resolveEntry.createResolve).to.be.a('function');
      expect(resolveEntry.COMMIT_REASON).to.equal(COMMIT_REASON);
    });

    it('rewrites the record of a list once it has no open markers', async () => {
      const list = (...items) => `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`;
      const source = page(`<div><p>Intro</p>${list('One', 'Two', 'Upstream item')}</div>`);
      const target = page(`<div><p>Intro</p>${list('One', 'Two', 'Local item')}</div>`);
      const first = await copy({
        source, target, behavior: 'merge', recordBaseline: true,
      });
      const { groups } = v2Merge.diffSummary(first.html);
      const resolved = groups.reduce((html, { id }) => resolve(html, id, CHOICE.mine), first.html);
      const upList = await unit(list('One', 'Two', 'Upstream item'));
      const localList = await unit(list('One', 'Two', 'Local item'));
      const { records, pending } = stateOf(resolved);
      expect(records[2]).to.deep.equal(rec(upList, localList));
      expect(pending).to.deep.equal({});
      const next = await copy({ source, target: resolved, behavior: 'merge', recordBaseline: true });
      expect(next.report.counts.needsReview).to.equal(0);
    });

    it('hashes the local side the way the next rollout does, links included', async () => {
      const linked = { site, config: { config: { data: [{ key: 'source.fragment.hostnames', value: 'main--other--org.aem.live' }] } } };
      const target = (await inSync()).replace('<p>A</p>', '<p>A <a href="https://main--other--org.hlx.page/x">x</a></p>');
      const card = await copy({
        source: UPSTREAM, target, sourceVersion: 'v2', ...linked,
      });
      const preserved = resolve(card.html, 'g1', CHOICE.mine, linked);
      const rolled = await v2Merge.getBlockHashes({
        doc: v2Merge.parse(adapter.canonicalize(preserved)), ...linked,
      });
      expect(stateOf(preserved).records[1].memo).to.equal(rolled[1]);
    });

    it('records review hashes only for a page without a sync state', () => {
      const a = 'aaaaaaaaaaaa';
      const b = 'bbbbbbbbbbbb';
      const value = formatSyncState({
        path: PATH, records: [{ group: 'g1' }], pending: { g1: { span: [rec(a)], proposal: [b], version: 'v1' } },
      });
      const metadata = new Map([['SyncState', value]]);
      recordDecision(metadata, { accepted: [b], rejected: [a] });
      expect([...metadata]).to.deep.equal([['SyncState', value]]);
      const legacy = new Map();
      resolveEntry.recordDecision(legacy, { accepted: [b], rejected: [a] });
      expect([...legacy]).to.deep.equal([['acceptedHashes', b], ['rejectedHashes', a]]);
      const broken = new Map([['syncstate', 'not a state']]);
      recordDecision(broken, { accepted: [b] });
      expect(broken.get('acceptedHashes')).to.equal(b);
    });

    it('writes nothing for a group that is only partly resolved', () => {
      const html = withState('<div><da-diff-deleted data-mdast="ignore" data-diff-group="g1" data-diff-side="source" data-diff-kind="changed"><p>Up</p></da-diff-deleted><p da-diff-added="" data-diff-group="g1" data-diff-side="local" data-diff-kind="changed">Mine</p></div>', [{ group: 'g1' }], {
        g1: { span: [rec(H.A)], proposal: [H.Up], version: '' },
      });
      const { state, metadata } = adapter.aem2doc(html);
      const [source] = resolveEntry.findGroup(state.doc, 'g1').markers;
      const before = metadata.get(SYNC_STATE_KEY);
      v2Merge.resolveMarkers({
        state, positions: [source.pos], choice: CHOICE.mine, metadata,
      });
      expect(metadata.get(SYNC_STATE_KEY)).to.equal(before);
    });
  });
});
