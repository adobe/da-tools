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
import { expect } from './helpers.js';
import {
  buildModel, findLocation, sourcePage, sourceChain, targetPages, targetLocations, targetPath,
} from '../src/tree.js';

const model = (sites) => buildModel({ sites });
const issueCodes = (built) => built.issues.map((entry) => `${entry.code}@${entry.locationId}`);

const GLOBAL = [
  { path: '/en', language: 'en-US', level: 'Global' },
  { path: '/de', language: 'de', source: '/en', modes: 'translate,copy' },
  { path: '/de/at', language: 'de-AT', source: '/de' },
];

describe('tree model', () => {
  it('builds locations across sites and resolves them', () => {
    const built = model({ global: GLOBAL, brand: [{ path: '/', language: 'en-US', source: 'global:/en' }] });
    expect(built.locations.size).to.equal(4);
    expect(built.issues).to.deep.equal([]);
    expect(built.locations.get('brand:/').valid).to.equal(true);
  });

  it('finds the deepest containing location and ignores dot folders', () => {
    const built = model({ global: [...GLOBAL, { path: '/', language: 'en' }] });
    expect(findLocation(built, 'global', '/de/at/page.html').id).to.equal('global:/de/at');
    expect(findLocation(built, 'global', '/de/page.html').id).to.equal('global:/de');
    expect(findLocation(built, 'global', '/other.html').id).to.equal('global:/');
    expect(findLocation(built, 'global', '/.da/loc/x.json')).to.equal(null);
    expect(findLocation(built, 'nope', '/x.html')).to.equal(null);
  });

  it('maps a page to its source page and builds the chain', () => {
    const built = model({ global: GLOBAL });
    const ref = sourcePage(built, 'global', '/de/at/a/b.html');
    expect(ref).to.include({ site: 'global', path: '/de/a/b.html' });
    const chain = sourceChain(built, 'global', '/de/at/a/b.html').map((entry) => entry.path);
    expect(chain).to.deep.equal(['/de/at/a/b.html', '/de/a/b.html', '/en/a/b.html']);
    expect(sourcePage(built, 'global', '/en/a.html')).to.equal(null);
  });

  it('gives no source page when the path belongs to a nested location in the source', () => {
    const built = model({
      global: [
        { path: '/en', language: 'en' },
        { path: '/en/legal', language: 'en' },
        { path: '/de', language: 'de', source: '/en', modes: 'translate' },
      ],
    });
    expect(sourcePage(built, 'global', '/de/legal/x.html')).to.equal(null);
    expect(sourcePage(built, 'global', '/de/home.html')).to.include({ path: '/en/home.html' });
    const nested = model({
      global: [
        { path: '/', language: 'en' },
        { path: '/de', language: 'de', source: '/', modes: 'translate' },
        { path: '/en', language: 'en' },
      ],
    });
    expect(sourcePage(nested, 'global', '/de/en/x.html')).to.equal(null);
  });

  it('lists target locations and pages downward', () => {
    const built = model({ global: GLOBAL, brand: [{ path: '/', language: 'en-US', source: 'global:/en' }] });
    expect(targetLocations(built, 'global:/en').map((entry) => entry.id)).to.have.members(['global:/de', 'brand:/']);
    expect(targetPages(built, 'global', '/en/a.html').map((entry) => `${entry.site}${entry.path}`))
      .to.have.members(['global/de/a.html', 'brand/a.html']);
    const target = built.locations.get('global:/de');
    expect(targetPath(built, target, '/en/x/y.html')).to.equal('/de/x/y.html');
  });

  it('reports unknown-source when the source site was read but has no such location', () => {
    const built = model({ a: [{ path: '/', language: 'de', source: 'b:/en', modes: 'translate' }], b: [] });
    expect(issueCodes(built)).to.include('unknown-source@a:/');
    expect(built.locations.get('a:/').valid).to.equal(false);
  });

  it('reports source-unresolved when the source site could not be read, and keeps the location usable', () => {
    const built = model({ a: [{ path: '/', language: 'de', source: 'b:/en', modes: 'translate' }], b: null });
    const entry = built.issues.find((item) => item.code === 'source-unresolved');
    expect(entry.level).to.equal('warning');
    expect(built.locations.get('a:/')).to.include({ valid: true, resolved: false });
  });

  it('reports ancestor-unresolved further up', () => {
    const built = model({
      a: [{ path: '/', language: 'fr', source: 'b:/', modes: 'translate' }],
      b: [{ path: '/', language: 'de', source: 'c:/', modes: 'translate' }],
      c: null,
    });
    expect(issueCodes(built)).to.include('ancestor-unresolved@a:/');
    expect(built.locations.get('a:/').resolved).to.equal(false);
  });

  it('reports cycles', () => {
    const built = model({
      a: [{ path: '/', language: 'en', source: 'b:/' }],
      b: [{ path: '/', language: 'en', source: 'a:/' }],
    });
    expect(issueCodes(built)).to.include.members(['cycle@a:/', 'cycle@b:/']);
    expect(built.locations.get('a:/').valid).to.equal(false);
  });

  it('reports max-depth on the first location past five levels and invalid-ancestor below it', () => {
    const rows = ['/a', '/b', '/c', '/d', '/e', '/f', '/g'].map((path, index, all) => ({
      path, language: 'en', ...(index ? { source: all[index - 1] } : {}),
    }));
    const built = model({ s: rows });
    expect(issueCodes(built)).to.include('max-depth@s:/f');
    expect(issueCodes(built)).to.not.include('max-depth@s:/e');
    expect(issueCodes(built)).to.include('invalid-ancestor@s:/g');
    expect(built.issues.find((item) => item.code === 'invalid-ancestor').related).to.equal('s:/f');
    expect(built.locations.get('s:/e').valid).to.equal(true);
    expect(built.locations.get('s:/g').valid).to.equal(false);
  });

  it('reports translate-same-language as an error and cross-language copy as a warning', () => {
    const built = model({
      s: [
        { path: '/en', language: 'en-US' },
        { path: '/uk', language: 'en-GB', source: '/en', modes: 'translate' },
        { path: '/de', language: 'de', source: '/en', modes: 'copy' },
        { path: '/fr', language: 'fr', source: '/en', modes: 'copy,translate' },
      ],
    });
    expect(issueCodes(built)).to.include('translate-same-language@s:/uk');
    const warning = built.issues.find((item) => item.code === 'cross-language-without-translate');
    expect(warning).to.include({ locationId: 's:/de', level: 'warning' });
    expect(issueCodes(built).filter((code) => code.endsWith('s:/fr'))).to.deep.equal([]);
  });

  it('keeps nested locations in one site valid', () => {
    const built = model({ s: [{ path: '/', language: 'en' }, { path: '/de', language: 'de', source: '/', modes: 'translate' }] });
    expect(built.issues).to.deep.equal([]);
  });
});
