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
import { mainBlockHashes, mainRolloutBase } from './main-rollout.js';
import {
  CHOICE, OUTCOME, REASON, formatSyncState, parseSyncState, recordDecision, getDiffHash,
} from '../src/index.js';
import * as resolveEntry from '../src/resolve-entry.js';

const PATH = '/org/Site/page.html';
const site = 'site';
const config = { config: { data: [] } };
const hashing = { site, config };

const page = (main, rows = []) => `<body><header></header><main>${main}</main>${rows.length
  ? `<div class="da-metadata">${rows.map(([key, value]) => `<div><div>${key}</div><div>${value}</div></div>`).join('')}</div>`
  : ''}<footer></footer></body>`;
const main = (...texts) => `<div>${texts.map((text) => `<p>${text}</p>`).join('')}</div>`;

const rowsOf = (html) => [...v2Merge.parse(html).querySelectorAll('body > .da-metadata > div')]
  .map(({ children: [key, value] }) => [key.textContent.trim(), value.textContent.trim()]);
const rowOf = (html, name) => rowsOf(html).find(([key]) => key.toLowerCase() === name)?.[1];
const keysOf = (html) => rowsOf(html).map(([key]) => key);
const textsOf = (html) => [...v2Merge.parse(html).querySelectorAll('main > div > p')]
  .map((el) => el.textContent.trim());
const withRow = (html, key, value) => {
  const rows = rowsOf(html).filter(([name]) => name.toLowerCase() !== key);
  const doc = v2Merge.parse(html);
  return page(doc.querySelector('main').innerHTML, value === null ? rows : [...rows, [key, value]]);
};

const mainBase = (html) => mainRolloutBase(PATH, mainBlockHashes({
  doc: v2Merge.parse(adapter.canonicalize(html)), ...hashing,
}));

const copy = (options) => v2Merge.applyCopy({
  path: PATH, ...hashing, legacyMetadata: true, sourceVersion: 'v1', ...options,
});
const smart = (source, target, options = {}) => copy({
  source, target, behavior: 'smart-overwrite', ...options,
});
const mark = (source, target, options = {}) => v2Merge.markInSync({
  source, target, path: PATH, ...hashing, legacyMetadata: true, sourceVersion: 'v1', ...options,
});
const stateOf = (html) => v2Merge.readSyncState(html, PATH);

const UPSTREAM = page(main('A', 'B', 'C'));

async function inSync(local = page(main('A', 'B', 'C'))) {
  const { html } = await mark(UPSTREAM, local);
  return html;
}

describe('dual mode (legacyMetadata)', () => {
  describe('writes rolloutbase as da-nx main does', () => {
    it('on a first rollout', async () => {
      const result = await smart(UPSTREAM, page(main('A', 'B local', 'C')));
      expect(result.report.reason).to.equal(REASON.noBaseline);
      expect(keysOf(result.html)).to.deep.equal(['syncstate', 'rolloutbase']);
      expect(rowOf(result.html, 'rolloutbase')).to.equal(mainBase(UPSTREAM));
    });

    it('on a rollout into an empty page and into a missing one', async () => {
      const source = page(main('A', 'B'));
      const empty = await smart(source, page('<div></div>'));
      expect(rowOf(empty.html, 'rolloutbase')).to.equal(mainBase(source));
      const missing = await smart(source, null);
      expect(rowOf(missing.html, 'rolloutbase')).to.equal(mainBase(source));
    });

    it('on a smart rollout that applies upstream and keeps local edits', async () => {
      const target = (await inSync()).replace('<p>C</p>', '<p>C local</p>');
      const source = page(main('A2', 'B', 'C'));
      const result = await smart(source, target);
      expect(textsOf(result.html)).to.deep.equal(['A2', 'B', 'C local']);
      expect(keysOf(result.html)).to.deep.equal(['syncstate', 'rolloutbase']);
      expect(rowOf(result.html, 'rolloutbase')).to.equal(mainBase(source));
    });

    it('on a conflict kept local', async () => {
      const target = (await inSync()).replace('<p>A</p>', '<p>A local</p>');
      const source = page(main('A2', 'B', 'C3'));
      const result = await smart(source, target);
      expect(result.report.counts.skipped).to.equal(1);
      expect(textsOf(result.html)).to.deep.equal(['A local', 'B', 'C3']);
      expect(rowOf(result.html, 'rolloutbase')).to.equal(mainBase(source));
    });

    it('on a conflict it keeps without markers, so later rollouts report nothing', async () => {
      const target = (await inSync()).replace('<p>B</p>', '<p>B local</p>');
      const source = page(`${main('A')}${main('B2', 'C')}`);
      const result = await smart(source, target);
      expect(result.report.outcome).to.equal(OUTCOME.needsReview);
      expect(textsOf(result.html)).to.deep.equal(['A', 'B local', 'C']);
      expect(rowOf(result.html, 'rolloutbase')).to.equal(mainBase(source));
      const again = await smart(source, result.html);
      expect(again.html).to.equal(null);
      expect(again.report.outcome).to.equal(OUTCOME.unchanged);
    });

    it('on an upstream reorder the page keeps, in the order main keeps', async () => {
      const base = page(`${main('A', 'B')}${main('C', 'D')}`);
      const target = (await mark(base, page(`${main('A local', 'B')}${main('C', 'D')}`))).html;
      const source = page(`${main('C', 'D')}${main('A', 'B')}`);
      const result = await smart(source, target);
      expect(result.report.reordered).to.equal(true);
      expect(keysOf(result.html)).to.deep.equal(['syncstate', 'rolloutbase', 'rolloutorder']);
      expect(rowOf(result.html, 'rolloutbase')).to.equal(mainBase(base));
    });

    it('on an overwrite and a merge that record', async () => {
      const source = page(main('A2', 'B', 'C'));
      const target = page(main('A', 'B local', 'C'));
      const overwritten = await copy({
        source, target, behavior: 'overwrite', recordBaseline: true,
      });
      expect(keysOf(overwritten.html)).to.deep.equal(['syncstate', 'rolloutbase']);
      expect(rowOf(overwritten.html, 'rolloutbase')).to.equal(mainBase(source));
      const merged = await copy({
        source, target, behavior: 'merge', recordBaseline: true,
      });
      expect(keysOf(merged.html)).to.deep.equal(['syncstate', 'rolloutbase']);
      expect(rowOf(merged.html, 'rolloutbase')).to.equal(mainBase(source));
      const same = await copy({
        source, target: page(main('A2', 'B', 'C')), behavior: 'merge', recordBaseline: true,
      });
      expect(keysOf(same.html)).to.deep.equal(['syncstate', 'rolloutbase']);
      expect(rowOf(same.html, 'rolloutbase')).to.equal(mainBase(source));
    });

    it('on markInSync', async () => {
      const result = await mark(UPSTREAM, page(main('A', 'B local', 'C')));
      expect(result.sync).to.equal('marked');
      expect(keysOf(result.html)).to.deep.equal(['syncstate', 'rolloutbase']);
      expect(rowOf(result.html, 'rolloutbase')).to.equal(mainBase(UPSTREAM));
      expect(parseSyncState(result.baseline).rolloutBaseHash)
        .to.equal(getDiffHash(mainBase(UPSTREAM)));
    });

    it('drops rolloutorder only where main does', async () => {
      const target = withRow(await inSync(), 'rolloutorder', `${PATH.toLowerCase()}|0123456789ab`);
      const merged = await copy({
        source: page(main('A2', 'B', 'C')), target, behavior: 'merge', recordBaseline: true,
      });
      expect(keysOf(merged.html)).to.not.include('rolloutorder');
    });

    it('keeps acceptedhashes for the apps that still read it', async () => {
      const target = withRow(await inSync(), 'acceptedHashes', 'aaaaaaaaaaaa');
      const result = await smart(page(main('A2', 'B', 'C')), target);
      expect(keysOf(result.html)).to.deep.equal(['syncstate', 'rolloutbase', 'acceptedHashes']);
    });
  });

  describe('sync state format', () => {
    it('stores a hash of the written rolloutbase', async () => {
      const html = await inSync();
      const value = rowOf(html, 'syncstate');
      const hash = getDiffHash(rowOf(html, 'rolloutbase'));
      expect(value.endsWith(`|${hash}`)).to.equal(true);
      expect(value.split('|')).to.have.length(6);
      expect(stateOf(html).rolloutBaseHash).to.equal(hash);
      expect(parseSyncState(formatSyncState(stateOf(html)))).to.deep.equal(stateOf(html));
    });

    it('reads a state without the hash as before, whatever rolloutbase holds', async () => {
      const plain = await v2Merge.markInSync({
        source: UPSTREAM, target: page(main('A', 'B', 'C')), path: PATH, ...hashing,
      });
      expect(plain.baseline.split('|')).to.have.length(5);
      expect(parseSyncState(plain.baseline)).to.not.have.property('rolloutBaseHash');
      const html = withRow(plain.html, 'rolloutbase', `${PATH.toLowerCase()}|0123456789ab`);
      expect(stateOf(html)).to.deep.equal(parseSyncState(plain.baseline));
    });

    it('rejects a malformed hash', () => {
      const value = formatSyncState({ path: PATH, records: [] });
      expect(parseSyncState(`${value}|nothex`)).to.equal(null);
      expect(parseSyncState(`${value}|0123456789ab`).rolloutBaseHash).to.equal('0123456789ab');
    });

    it('writes nothing again while upstream is unchanged', async () => {
      const first = await smart(page(main('A2', 'B', 'C')), await inSync());
      const again = await smart(page(main('A2', 'B', 'C')), first.html);
      expect(again.html).to.equal(null);
      expect(again.report.outcome).to.equal(OUTCOME.unchanged);
    });
  });

  describe('an old app wrote since', () => {
    const oldRollout = (html, source, content) => withRow(
      page(content, rowsOf(html)),
      'rolloutbase',
      mainBase(source),
    );
    const U1 = page(main('A', 'B', 'C2'));
    const reviewHashOf = async (html, idx) => (await v2Merge.getReviewHashes({
      doc: v2Merge.parse(adapter.canonicalize(html)), ...hashing,
    }))[idx];

    it('ignores the sync state and migrates from rolloutbase', async () => {
      const dual = await inSync();
      const old = oldRollout(dual, U1, main('A', 'B', 'C local'));
      expect(rowOf(old, 'syncstate')).to.equal(rowOf(dual, 'syncstate'));
      expect(stateOf(old)).to.equal(null);
      const unchanged = await smart(U1, old);
      expect(unchanged.html).to.equal(null);
      expect(unchanged.report.outcome).to.equal(OUTCOME.unchanged);
      const next = page(main('A3', 'B', 'C2'));
      const result = await smart(next, old);
      const migrated = await smart(next, withRow(old, 'syncstate', null));
      expect(textsOf(result.html)).to.deep.equal(['A3', 'B', 'C local']);
      expect(rowsOf(result.html).sort()).to.deep.equal(rowsOf(migrated.html).sort());
      expect(rowOf(result.html, 'rolloutbase')).to.equal(mainBase(next));
    });

    it('migrates review hashes with it', async () => {
      const next = page(main('A', 'X', 'B', 'C3'));
      const old = withRow(
        oldRollout(await inSync(), U1, main('A', 'B', 'C2')),
        'rejectedHashes',
        await reviewHashOf(next, 2),
      );
      const result = await smart(next, old);
      const migrated = await smart(next, withRow(old, 'syncstate', null));
      expect(textsOf(result.html)).to.deep.equal(['A', 'B', 'C3']);
      expect(rowsOf(result.html).sort()).to.deep.equal(rowsOf(migrated.html).sort());
    });

    it('starts over when rolloutbase is gone', async () => {
      const dual = await inSync();
      const old = withRow(dual.replace('<p>B</p>', '<p>B local</p>'), 'rolloutbase', null);
      expect(stateOf(old)).to.equal(null);
      const result = await smart(page(main('A2', 'B', 'C')), old);
      expect(result.report.reason).to.equal(REASON.noBaseline);
    });
  });

  describe('without the option', () => {
    it('removes the legacy rows and stores no hash', async () => {
      const dual = (await inSync()).replace('<p>C</p>', '<p>C local</p>');
      const result = await smart(page(main('A2', 'B', 'C')), dual, { legacyMetadata: false });
      expect(keysOf(result.html)).to.deep.equal(['syncstate']);
      expect(stateOf(result.html)).to.not.have.property('rolloutBaseHash');
      const marked = await mark(UPSTREAM, page(main('A', 'B', 'C')), { legacyMetadata: false });
      expect(keysOf(marked.html)).to.deep.equal(['syncstate']);
    });
  });

  describe('editor', () => {
    const a = 'aaaaaaaaaaaa';
    const b = 'bbbbbbbbbbbb';
    const value = formatSyncState({ path: PATH, records: [{ base: a, memo: a, version: '' }] });

    it('records review hashes on a page with both rows', () => {
      const base = `${PATH.toLowerCase()}|${a}`;
      const dual = new Map([['syncstate', `${value}|${getDiffHash(base)}`], ['rolloutbase', base]]);
      recordDecision(dual, { accepted: [b], rejected: [a] });
      expect(dual.get('acceptedHashes')).to.equal(b);
      expect(dual.get('rejectedHashes')).to.equal(a);
      const only = new Map([['syncstate', value]]);
      resolveEntry.recordDecision(only, { accepted: [b], rejected: [a] });
      expect([...only.keys()]).to.deep.equal(['syncstate']);
    });

    it('reads the sync state of editor metadata only while rolloutbase matches its hash', () => {
      const base = `${PATH.toLowerCase()}|${a}`;
      const dual = `${value}|${getDiffHash(base)}`;
      const state = parseSyncState(dual);
      expect(resolveEntry.getSyncState(new Map([['SyncState', dual], ['rolloutBase', base]])))
        .to.deep.equal(state);
      expect(resolveEntry.getSyncState(new Map([['syncstate', dual], ['rolloutbase', `${base},${b}`]])))
        .to.equal(null);
      expect(resolveEntry.getSyncState(new Map([['syncstate', dual]]))).to.equal(null);
      expect(resolveEntry.getSyncState(new Map([['syncstate', value]]))).to.deep.equal(parseSyncState(value));
      expect(resolveEntry.getSyncState(new Map([['syncstate', 'not a state']]))).to.equal(null);
      expect(resolveEntry.getSyncState(new Map())).to.equal(null);
    });

    it('resolves and commits a card on a dual page, keeping the hash', async () => {
      const target = (await inSync()).replace('<p>A</p>', '<p>A local</p>');
      const card = await smart(page(main('A2', 'Y', 'B', 'C')), target);
      const hash = stateOf(card.html).rolloutBaseHash;
      expect(hash).to.match(/^[0-9a-f]{12}$/);
      const resolved = v2Merge.resolveHtml(card.html, 'g1', CHOICE.mine, hashing);
      expect(keysOf(resolved)).to.include.members(['acceptedHashes', 'rejectedHashes']);
      const committed = v2Merge.commitReviewHtml(resolved, hashing);
      expect(committed.committed).to.deep.equal(['g1']);
      expect(stateOf(committed.html).rolloutBaseHash).to.equal(hash);
      expect(stateOf(committed.html).pending).to.deep.equal({});
    });

    it('treats a sync state an old app outdated as absent', async () => {
      const target = (await inSync()).replace('<p>A</p>', '<p>A local</p>');
      const card = await smart(page(main('A2', 'Y', 'B', 'C')), target);
      const old = withRow(card.html, 'rolloutbase', `${PATH.toLowerCase()}|${a}`);
      const resolved = v2Merge.resolveHtml(old, 'g1', CHOICE.mine, hashing);
      expect(v2Merge.commitReviewHtml(resolved, hashing).committed).to.deep.equal([]);
      expect(keysOf(resolved)).to.include('acceptedHashes');
    });
  });
});
