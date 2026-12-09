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
import { CHOICE, LOC_MARKERS, formatRolloutBase } from '../src/index.js';

const PATH = '/org/site/page.html';
const site = 'site';
const config = { config: { data: [] } };
const hashing = { site, config };

const rows = (metadata) => Object.entries(metadata)
  .map(([key, value]) => `<div><div>${key}</div><div>${value}</div></div>`).join('');

const page = (main, metadata = {}) => `<body><header></header><main><div>${main}</div></main>${
  Object.keys(metadata).length ? `<div class="da-metadata">${rows(metadata)}</div>` : ''
}<footer></footer></body>`;

const copy = (options) => v2Merge.applyCopy({
  path: PATH, site, config, recordBaseline: true, conflictPolicy: 'review', ...options,
});

const hasMarkup = (html) => !!v2Merge.parse(html).querySelector(`${LOC_MARKERS}, da-diff-base`);
const textOf = (html) => v2Merge.parse(html).querySelector('main').textContent;

function resolveEach(html, choice) {
  const { groups } = v2Merge.diffSummary(html);
  const resolved = groups
    .reduce((acc, { id }) => v2Merge.resolveHtml(acc, id, choice, hashing) ?? acc, html);
  const settled = v2Merge.resolveAllHtml(resolved, choice, hashing) ?? resolved;
  return v2Merge.commitReviewHtml(settled, hashing).html ?? settled;
}

const baseOf = async (html) => formatRolloutBase(PATH, await v2Merge.getBlockHashes({
  doc: v2Merge.parse(adapter.canonicalize(html)), ...hashing,
}));

// The author deletes everything. The page keeps its sync state, so the next copy merges.
const emptied = (html) => html.replace(/<main>[\s\S]*<\/main>/, '<main><div></div></main>');
const withoutState = (html) => html.replace(/<div><div>syncstate<\/div><div>[^<]*<\/div><\/div>/, '');

const group = (text) => `<div class="block-group-start"><div><div>start</div></div></div><p>${text}</p><div class="block-group-end"><div><div>end</div></div></div>`;
const list = (...items) => `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`;

const CASES = {
  blocks: {
    source: page('<p>Intro</p><p>Upstream only</p><p>End</p>'),
    target: page('<p>Intro</p><p>Local only</p><p>End</p>'),
    upstream: 'Upstream only',
    local: 'Local only',
  },
  'list items': {
    source: page(`<p>Intro</p>${list('One', 'Two', 'Upstream item')}`),
    target: page(`<p>Intro</p>${list('One', 'Two', 'Local item')}`),
    upstream: 'Upstream item',
    local: 'Local item',
  },
  'block groups': {
    source: page(`<p>Intro</p>${group('Upstream group')}<p>End</p>`),
    target: page(`<p>Intro</p>${group('Local group')}<p>End</p>`),
    upstream: 'Upstream group',
    local: 'Local group',
  },
};

describe('resolve, then copy again', () => {
  Object.entries(CASES).forEach(([name, {
    source, target, upstream, local,
  }]) => {
    describe(name, () => {
      Object.values(CHOICE).forEach((choice) => {
        it(`merge settles after "${choice}"`, async () => {
          const first = await copy({ source, target, behavior: 'merge' });
          expect(hasMarkup(first.html)).to.equal(true);
          const resolved = resolveEach(first.html, choice);
          expect(hasMarkup(resolved)).to.equal(false);
          const next = await copy({ source, target: resolved, behavior: 'merge' });
          expect(next.report.outcome).to.not.equal('needs-review');
          if (next.html) expect(hasMarkup(next.html)).to.equal(false);
          const text = textOf(next.html ?? resolved);
          expect(text.includes(upstream)).to.equal([CHOICE.source, CHOICE.both].includes(choice));
          expect(text.includes(local)).to.equal([CHOICE.mine, CHOICE.both].includes(choice));
        });
      });

      it('smart-overwrite keeps a reject from its first review when the source changes elsewhere', async () => {
        const first = await copy({ source, target, behavior: 'smart-overwrite' });
        expect(first.report.reason).to.equal('no-baseline');
        const resolved = resolveEach(first.html, CHOICE.mine);
        const changed = source.replace('<p>Intro</p>', '<p>Intro changed</p>');
        const next = await copy({ source: changed, target: resolved, behavior: 'smart-overwrite' });
        expect(hasMarkup(next.html)).to.equal(false);
        expect(textOf(next.html)).to.include('Intro changed');
        expect(textOf(next.html)).to.not.include(upstream);
      });

      it('smart-overwrite keeps a page the author emptied empty', async () => {
        const first = await copy({ source, target, behavior: 'merge' });
        const resolved = emptied(resolveEach(first.html, CHOICE.mine));
        const next = await copy({ source, target: resolved, behavior: 'smart-overwrite' });
        expect(textOf(next.html ?? resolved)).to.not.include(upstream);
        expect(textOf(next.html ?? resolved)).to.not.include('Intro');
      });
    });
  });

  it('keeps a list kept against upstream when upstream changes it again, or marks it', async () => {
    const { source, target } = CASES['list items'];
    const first = await copy({ source, target, behavior: 'smart-overwrite' });
    const resolved = resolveEach(first.html, CHOICE.mine);
    const changed = source.replace('<li>Upstream item</li>', '<li>Upstream item</li><li>Another</li>');
    const next = await copy({ source: changed, target: resolved, behavior: 'smart-overwrite' });
    expect(next.html).to.equal(null);
    expect(next.report.outcome).to.equal('incomplete');
    expect(next.report.keptLocal).to.have.length(1);
    const marked = await copy({
      source: changed, target: resolved, behavior: 'smart-overwrite', keptPolicy: 'mark',
    });
    expect(marked.report.groups.map(({ reason }) => reason)).to.deep.equal(['previously-kept-local']);
    expect(textOf(marked.html)).to.include('Another');
    const settled = resolveEach(marked.html, CHOICE.mine);
    const again = await copy({ source: changed, target: settled, behavior: 'smart-overwrite' });
    expect(again.report.outcome).to.equal('unchanged');
  });

  it('offers a rejected list item again when the page has it', async () => {
    const { source, target } = CASES['list items'];
    const first = await copy({ source, target, behavior: 'smart-overwrite' });
    const resolved = resolveEach(first.html, CHOICE.mine).replace('<li>Local item</li>', '<li>Local item</li><li>Upstream item</li>');
    const changed = source.replace('<li>Upstream item</li>', '<li>Upstream item</li><li>Another</li>');
    const next = await copy({ source: changed, target: resolved, behavior: 'smart-overwrite' });
    const upstreamSide = [...v2Merge.parse(next.html).querySelectorAll('da-diff-deleted')]
      .map((el) => el.textContent).join();
    expect(upstreamSide).to.include('Upstream item');
  });

  it('settles a smart-overwrite conflict for every choice', async () => {
    const base = page('<p>A</p><p>B</p><p>C</p>');
    const source = page('<p>A</p><p>B upstream</p><p>C</p>');
    const target = page('<p>A</p><p>B local</p><p>C</p>', { rolloutbase: await baseOf(base) });
    await Promise.all(Object.values(CHOICE).map(async (choice) => {
      const first = await copy({ source, target, behavior: 'smart-overwrite', baselineHtml: base });
      expect(first.report.groups.map(({ reason }) => reason)).to.deep.equal(['both-changed']);
      const resolved = resolveEach(first.html, choice);
      expect(hasMarkup(resolved)).to.equal(false);
      const next = await copy({ source, target: resolved, behavior: 'smart-overwrite' });
      expect(next.report.outcome).to.equal('unchanged');
    }));
  });

  it('keeps an hlx.page link out of a page the author emptied, until it has no records', async () => {
    const base = page('<p>A</p><p>B</p>');
    const source = page('<p>A</p><p>B <a href="https://main--site--org.hlx.page/x">new</a></p>');
    const target = page('<p>A</p><p>B local</p>', { rolloutbase: await baseOf(base) });
    const first = await copy({ source, target, behavior: 'smart-overwrite' });
    expect(first.html).to.include('hlx.page');
    const resolved = emptied(resolveEach(first.html, CHOICE.mine));
    const next = await copy({ source, target: resolved, behavior: 'smart-overwrite' });
    expect(textOf(next.html ?? resolved)).to.not.include('new');
    const fresh = await copy({ source, target: withoutState(resolved), behavior: 'smart-overwrite' });
    expect(textOf(fresh.html)).to.include('new');
  });
});

describe('similar lists are paired one to one', () => {
  const ul = (...items) => `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`;
  const sections = (...lists) => `<body><header></header><main>${lists.map((html) => `<div>${html}</div>`).join('')}</main><footer></footer></body>`;
  const MARKERS = 'da-diff-deleted, da-diff-added, [da-diff-added], da-diff-base';
  const markerCount = (html) => v2Merge.parse(html).querySelectorAll(MARKERS).length;
  const resolveAll = (html, choice) => v2Merge.resolveAllHtml(html, choice, hashing) ?? html;
  const merged = (source, target) => v2Merge.applyCopy({
    path: PATH, site, config, source, target, behavior: 'merge', recordBaseline: false,
  });

  const expectSettles = (html) => {
    expect(markerCount(html)).to.be.greaterThan(0);
    expect(v2Merge.parse(html).querySelectorAll('li li, li :is(da-diff-added, da-diff-deleted) :is(da-diff-added, da-diff-deleted)').length).to.equal(0);
    [CHOICE.mine, CHOICE.source].forEach((choice) => {
      expect(markerCount(resolveAll(html, choice)), choice).to.equal(0);
    });
  };

  it('settles when two source lists resemble one target list', async () => {
    const source = sections(ul('A', 'B', 'C'), ul('A', 'B', 'D'));
    const target = sections(ul('A', 'B', 'E'));
    const { html } = await merged(source, target);
    expectSettles(html);
    expect(textOf(resolveAll(html, CHOICE.mine))).to.not.include('C');
    expect(textOf(resolveAll(html, CHOICE.source))).to.not.include('E');
  });

  it('settles when one source list resembles two target lists', async () => {
    const source = sections(ul('A', 'B', 'E'));
    const target = sections(ul('A', 'B', 'C'), ul('A', 'B', 'D'));
    const { html } = await merged(source, target);
    expectSettles(html);
    expect(textOf(resolveAll(html, CHOICE.mine))).to.not.include('E');
    expect(textOf(resolveAll(html, CHOICE.source))).to.not.match(/C|D/);
  });
});
