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
import { expect, mergeEngine, canonicalize } from './test-utils.js';
import { reviewHash } from '../src/utils/block-hash.js';
import { formatRolloutBase } from '../src/index.js';

const PATH = '/org/site/page.html';
const site = 'site';
const config = { config: { data: [] } };

const rows = (metadata) => Object.entries(metadata)
  .map(([key, value]) => `<div><div>${key}</div><div>${value}</div></div>`).join('');

const page = (main, metadata = {}) => `<body><header></header><main><div>${main}</div></main>${
  Object.keys(metadata).length ? `<div class="da-metadata">${rows(metadata)}</div>` : ''
}<footer></footer></body>`;

const copy = (options) => mergeEngine.applyCopy({
  path: PATH, site, config, ...options,
});

const canonicalMain = (html) => mergeEngine.parse(canonicalize(html)).querySelector('main');

const itemHash = (html, text) => reviewHash([...canonicalMain(html).querySelectorAll('li')]
  .find((li) => li.textContent.trim() === text));

const groupHash = (html) => {
  const blocks = [...canonicalMain(html).querySelector(':scope > div').children];
  const start = blocks.findIndex((el) => el.classList.contains('block-group-start'));
  const end = blocks.findIndex((el) => el.classList.contains('block-group-end'));
  return reviewHash(blocks.slice(start, end + 1));
};

const group = (text) => `<div class="block-group-start"><div><div>start</div></div></div><p>${text}</p><div class="block-group-end"><div><div>end</div></div></div>`;

const baseOf = (html) => mergeEngine.getBlockHashes({
  doc: mergeEngine.parse(canonicalize(html)), site, config,
});

const MARKERS = 'da-diff-deleted, da-diff-added, [da-diff-added]';
const markersOf = (html) => [...mergeEngine.parse(html).querySelectorAll(MARKERS)];
const textOf = (html) => mergeEngine.parse(html).querySelector('main').textContent;

describe('review hashes of list items and block groups', () => {
  const list = (...items) => `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`;

  describe('merge', () => {
    it('leaves out a source list item the author rejected', async () => {
      const source = page(`<p>Intro</p>${list('One', 'Two', 'New')}`);
      const target = page(`<p>Intro</p>${list('One', 'Two')}`);
      const offered = await copy({ source, target, behavior: 'merge', recordBaseline: false });
      expect(markersOf(offered.html)).to.have.length(1);
      const rejected = await copy({
        source,
        target: page(`<p>Intro</p>${list('One', 'Two')}`, { rejectedHashes: itemHash(source, 'New') }),
        behavior: 'merge',
        recordBaseline: false,
      });
      expect(markersOf(rejected.html)).to.have.length(0);
      expect(textOf(rejected.html)).to.not.include('New');
    });

    it('keeps a list item the author accepted without marking it', async () => {
      const source = page(list('One', 'Two', 'Mine'));
      const target = page(list('One', 'Two', 'Theirs'));
      const result = await copy({
        source,
        target: page(list('One', 'Two', 'Theirs'), {
          acceptedHashes: `${itemHash(source, 'Mine')},${itemHash(target, 'Theirs')}`,
        }),
        behavior: 'merge',
        recordBaseline: false,
      });
      expect(markersOf(result.html)).to.have.length(0);
      expect(textOf(result.html)).to.include('Mine');
      expect(textOf(result.html)).to.include('Theirs');
    });

    it('leaves out a source block group the author rejected', async () => {
      const source = page(`<p>Intro</p>${group('Grouped')}`);
      const rejected = await copy({
        source,
        target: page('<p>Intro</p>', { rejectedHashes: groupHash(source) }),
        behavior: 'merge',
        recordBaseline: false,
      });
      expect(markersOf(rejected.html)).to.have.length(0);
      expect(textOf(rejected.html)).to.not.include('Grouped');
    });

    it('keeps a block group the author accepted without marking it', async () => {
      const target = page(`<p>Intro</p>${group('Local group')}`);
      const result = await copy({
        source: page('<p>Intro</p>'),
        target: page(`<p>Intro</p>${group('Local group')}`, { acceptedHashes: groupHash(target) }),
        behavior: 'merge',
        recordBaseline: false,
      });
      expect(markersOf(result.html)).to.have.length(0);
      expect(textOf(result.html)).to.include('Local group');
    });

    it('still offers a block group that was not decided', async () => {
      const source = page(`<p>Intro</p>${group('Grouped')}`);
      const result = await copy({
        source, target: page('<p>Intro</p>', { rejectedHashes: 'aaaaaaaaaaaa' }), behavior: 'merge', recordBaseline: false,
      });
      expect(markersOf(result.html)).to.have.length(1);
    });
  });

  describe('smart-overwrite', () => {
    it('keeps rejected list items and block groups out of an emptied page', async () => {
      const source = page(`${list('One', 'New')}${group('Grouped')}<p>Kept</p>`);
      const rejectedHashes = `${itemHash(source, 'New')},${groupHash(source)}`;
      const result = await copy({
        source, target: page('', { rejectedHashes }), behavior: 'smart-overwrite',
      });
      const text = textOf(result.html);
      expect(text).to.include('One');
      expect(text).to.include('Kept');
      expect(text).to.not.include('New');
      expect(text).to.not.include('Grouped');
    });

    it('drops a list emptied by rejected items from an emptied page', async () => {
      const source = page(`${list('Only')}<p>Kept</p>`);
      const result = await copy({
        source, target: page('', { rejectedHashes: itemHash(source, 'Only') }), behavior: 'smart-overwrite',
      });
      expect(mergeEngine.parse(result.html).querySelector('main ul')).to.equal(null);
    });

    it('leaves out a rejected source block group', async () => {
      const before = page('<p>Intro</p><p>End</p>');
      const source = page(`<p>Intro</p>${group('Grouped')}<p>End</p>`);
      const base = await baseOf(before);
      const target = page('<p>Intro local</p><p>End</p>', {
        rolloutbase: formatRolloutBase(PATH, base), rejectedHashes: groupHash(source),
      });
      const result = await copy({ source, target, behavior: 'smart-overwrite' });
      expect(result.html).to.equal(null);
      expect(result.report.outcome).to.equal('unchanged');
      const unrejected = await copy({
        source,
        target: page('<p>Intro local</p><p>End</p>', { rolloutbase: formatRolloutBase(PATH, base) }),
        behavior: 'smart-overwrite',
      });
      expect(textOf(unrejected.html)).to.include('Grouped');
    });

    it('leaves out a rejected source item when it merges a list item by item', async () => {
      const before = page(list('One', 'Two'));
      const source = page(list('One', 'Two', 'New'));
      const base = await baseOf(before);
      const open = '<li><da-diff-added data-diff-group="g1" data-diff-side="local" data-diff-kind="added">Local</da-diff-added></li>';
      const target = page(`<ul><li>One</li><li>Two</li>${open}</ul>`, {
        rolloutbase: formatRolloutBase(PATH, base), rejectedHashes: itemHash(source, 'New'),
      });
      const result = await copy({ source, target, behavior: 'smart-overwrite' });
      expect(result.report.contentChanged).to.equal(false);
      expect(result.html).to.include('syncstate');
      expect(textOf(result.html)).to.not.include('New');
      expect(result.report.outcome).to.equal('needs-review');
      const unrejected = await copy({
        source,
        target: page(`<ul><li>One</li><li>Two</li>${open}</ul>`, { rolloutbase: formatRolloutBase(PATH, base) }),
        behavior: 'smart-overwrite',
      });
      expect(textOf(unrejected.html)).to.include('New');
    });

    it('leaves out a rejected source item the page has in another list when it merges a list item by item', async () => {
      const before = page(`${list('One', 'Two')}<p>Mid</p>${list('New')}`);
      const source = page(`${list('One', 'Two', 'New')}<p>Mid</p>${list('New')}`);
      const base = await baseOf(before);
      const open = '<li><da-diff-added data-diff-group="g1" data-diff-side="local" data-diff-kind="added">Local</da-diff-added></li>';
      const target = page(`<ul><li>One</li><li>Two</li>${open}</ul><p>Mid</p>${list('New')}`, {
        rolloutbase: formatRolloutBase(PATH, base), rejectedHashes: itemHash(source, 'New'),
      });
      const result = await copy({ source, target, behavior: 'smart-overwrite' });
      expect(result.report.contentChanged).to.equal(false);
      const items = [...mergeEngine.parse(result.html ?? target).querySelectorAll('main li')]
        .map((li) => li.textContent);
      expect(items).to.deep.equal(['One', 'Two', 'Local', 'New']);
    });
  });
});

describe('review hashes of <pre> blocks', () => {
  const pre = (indent) => `<pre><code>if ready:\n${indent}finish()</code></pre>`;
  const hashOf = (html) => reviewHash(canonicalMain(page(html)).querySelector('pre'));

  it('differs when only the indentation inside <pre> differs', () => {
    expect(hashOf(pre('    '))).to.not.equal(hashOf(pre('        ')));
  });

  it('is stable for identical <pre> content', () => {
    expect(hashOf(pre('    '))).to.equal(hashOf(pre('    ')));
  });

  it('differs for block groups that only differ in <pre> indentation', () => {
    const grouped = (indent) => `<div class="block-group-start"><div><div>start</div></div></div>${pre(indent)}<div class="block-group-end"><div><div>end</div></div></div>`;
    expect(groupHash(page(grouped('    ')))).to.not.equal(groupHash(page(grouped('        '))));
  });
});

describe('stored review hashes from before <pre> whitespace counted', () => {
  const pre = (indent) => `<pre><code>if ready:\n${indent}finish()</code></pre>`;
  const preEl = (html) => canonicalMain(page(html)).querySelector('pre');
  const OLD = '1523c09c9f47';
  const legacyHash = (el) => reviewHash(el, { legacyPre: true });
  const rejectedOf = (html) => mergeEngine.parse(html)
    .querySelector('.da-metadata')?.textContent ?? '';

  it('reproduces the hash older editors stored', () => {
    expect(legacyHash(preEl(pre('    ')))).to.equal(OLD);
    expect(reviewHash(preEl(pre('    ')))).to.not.equal(OLD);
  });

  it('migrates a rejected <pre> block and does not offer it again', async () => {
    const source = page(`<p>Intro</p>${pre('    ')}`);
    const target = page('<p>Intro</p>', { rejectedHashes: OLD });
    const result = await copy({ source, target, behavior: 'merge', recordBaseline: false });
    expect(result.report.legacyHashes).to.equal(1);
    expect(markersOf(result.html)).to.have.length(0);
    expect(textOf(result.html)).to.not.include('finish()');
    expect(rejectedOf(result.html)).to.include(reviewHash(preEl(pre('    '))));
    expect(rejectedOf(result.html)).to.not.include(OLD);
  });

  it('keeps an accepted <pre> block accepted', async () => {
    const source = page('<p>Intro</p>');
    const local = `<p>Intro</p>${pre('    ')}`;
    const offered = await copy({
      source, target: page(local), behavior: 'merge', recordBaseline: false,
    });
    expect(markersOf(offered.html)).to.have.length.greaterThan(0);
    const result = await copy({
      source,
      target: page(local, { acceptedHashes: OLD }),
      behavior: 'merge',
      recordBaseline: false,
    });
    expect(result.report.legacyHashes).to.equal(1);
    expect(markersOf(result.html)).to.have.length(0);
    expect(textOf(result.html)).to.include('finish()');
  });

  it('treats a <pre> that differs only in whitespace as a different unit', async () => {
    const source = page(`<p>Intro</p>${pre('        ')}`);
    const target = page('<p>Intro</p>', { rejectedHashes: OLD });
    const result = await copy({ source, target, behavior: 'merge', recordBaseline: false });
    expect(result.report.legacyHashes).to.equal(1);
    expect(markersOf(result.html)).to.have.length(0);
    const other = await copy({
      source: page(`<p>Intro</p>${pre('    ')}${pre('        ')}`),
      target,
      behavior: 'merge',
      recordBaseline: false,
    });
    expect(other.report.legacyHashes).to.equal(0);
    expect(rejectedOf(other.html)).to.include(OLD);
    expect(markersOf(other.html)).to.have.length.greaterThan(0);
  });

  it('leaves an ambiguous legacy hash alone', async () => {
    const source = page(`<p>Intro</p>${pre('    ')}`);
    const target = page(`<p>Intro</p>${pre('        ')}`, { rejectedHashes: OLD });
    const result = await copy({ source, target, behavior: 'merge', recordBaseline: false });
    expect(result.report.legacyHashes).to.equal(0);
    expect(rejectedOf(result.html)).to.include(OLD);
  });

  it('migrates once and stays stable on the next copy', async () => {
    const source = page(`<p>Intro</p>${pre('    ')}`);
    const target = page('<p>Intro</p>', { rejectedHashes: OLD });
    const first = await copy({ source, target, behavior: 'merge', recordBaseline: false });
    const second = await copy({
      source, target: first.html, behavior: 'merge', recordBaseline: false,
    });
    expect(second.report.legacyHashes).to.equal(0);
    expect(markersOf(second.html)).to.have.length(0);
    expect(textOf(second.html)).to.not.include('finish()');
  });

  it('migrates a rejected <pre> inside a list item', async () => {
    const items = (indent) => `<p>Intro</p><ul><li>One</li><li>Two</li><li>${pre(indent)}</li></ul>`;
    const source = page(items('    '));
    const item = [...canonicalMain(source).querySelectorAll('li')].pop();
    const target = page('<p>Intro</p><ul><li>One</li><li>Two</li></ul>', {
      rejectedHashes: legacyHash(item),
    });
    const result = await copy({ source, target, behavior: 'merge', recordBaseline: false });
    expect(result.report.legacyHashes).to.equal(1);
    expect(markersOf(result.html)).to.have.length(0);
    expect(textOf(result.html)).to.not.include('finish()');
  });

  const emptyItem = '<li>Code<pre><code></code></pre></li>';
  const spacedItem = '<li>Code<pre><code> </code></pre></li>';
  const shared = '<li>One</li><li>Two</li>';

  it('leaves a list-item hash alone when another item with it did not change', async () => {
    const source = page(`<p>Intro</p><ul>${shared}${emptyItem}${spacedItem}</ul>`);
    const items = [...canonicalMain(source).querySelectorAll('li')];
    const stored = legacyHash(items[2]);
    expect(legacyHash(items[3])).to.equal(stored);
    expect(reviewHash(items[2])).to.equal(stored);
    expect(reviewHash(items[3])).to.not.equal(stored);
    const target = page(`<p>Intro</p><ul>${shared}</ul>`, { rejectedHashes: stored });
    const result = await copy({ source, target, behavior: 'merge', recordBaseline: false });
    expect(result.report.legacyHashes).to.equal(0);
    expect(rejectedOf(result.html)).to.include(stored);
    expect(rejectedOf(result.html)).to.not.include(reviewHash(items[3]));
  });

  it('leaves a block hash alone when another block with it did not change', async () => {
    const empty = '<pre><code></code></pre>';
    const spaced = '<pre><code> </code></pre>';
    const source = page(`<p>Intro</p>${empty}${spaced}`);
    const [first, second] = [...canonicalMain(source).querySelectorAll('pre')];
    const stored = legacyHash(first);
    expect(legacyHash(second)).to.equal(stored);
    const target = page('<p>Intro</p>', { rejectedHashes: stored });
    const result = await copy({ source, target, behavior: 'merge', recordBaseline: false });
    expect(result.report.legacyHashes).to.equal(0);
    expect(rejectedOf(result.html)).to.include(stored);
    expect(rejectedOf(result.html)).to.not.include(reviewHash(second));
  });

  it('keeps the stored baseline of a page with <pre>: merge hashes did not change', async () => {
    const main = `<p>A</p>${pre('    ')}`;
    const stored = { rolloutbase: formatRolloutBase(PATH, await baseOf(page(main))) };
    const result = await copy({
      source: page(`<p>A2</p>${pre('    ')}`),
      target: page(main, stored),
      behavior: 'smart-overwrite',
    });
    expect(result.report.reason).to.not.equal('no-baseline');
    expect(textOf(result.html)).to.include('A2');
  });
});
