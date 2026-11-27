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
import { expect, sheet } from './helpers.js';
import { parseSheet, serializeSheet, withTab } from '../src/sheet.js';

describe('sheet', () => {
  it('parses a multi-sheet file into tabs', () => {
    const parsed = parseSheet(sheet({ locations: [{ path: '/en' }], meta: [{ key: 'version', value: '1' }] }));
    expect(parsed.names).to.deep.equal(['locations', 'meta']);
    expect(parsed.tabs.locations).to.deep.equal([{ path: '/en' }]);
  });

  it('parses a single sheet as one tab', () => {
    const parsed = parseSheet(JSON.stringify({ total: 1, data: [{ a: '1' }] }));
    expect(parsed.single).to.equal(true);
    expect(parsed.tabs.data).to.deep.equal([{ a: '1' }]);
  });

  it('returns null for broken or unrelated JSON', () => {
    expect(parseSheet('{nope')).to.equal(null);
    expect(parseSheet('"text"')).to.equal(null);
  });

  it('round-trips and stringifies values', () => {
    const text = serializeSheet({ names: ['locations'], tabs: { locations: [{ path: '/en', n: 3, x: null }] } });
    const parsed = parseSheet(text);
    expect(parsed.tabs.locations).to.deep.equal([{ path: '/en', n: '3', x: '' }]);
    expect(JSON.parse(text)[':type']).to.equal('multi-sheet');
  });

  it('JSON-encodes object and array cells', () => {
    const text = serializeSheet({ names: ['t'], tabs: { t: [{ sealed: { kid: '1' }, list: [1, 2] }] } });
    const [row] = parseSheet(text).tabs.t;
    expect(JSON.parse(row.sealed)).to.deep.equal({ kid: '1' });
    expect(row.list).to.equal('[1,2]');
  });

  it('replaces or adds a tab and keeps the others', () => {
    const base = parseSheet(sheet({ locations: [], other: [{ a: '1' }] }));
    const next = withTab(base, 'meta', [{ key: 'version', value: '1' }]);
    expect(next.names).to.deep.equal(['locations', 'other', 'meta']);
    expect(next.tabs.other).to.deep.equal([{ a: '1' }]);
    expect(withTab(null, 'locations', []).names).to.deep.equal(['locations']);
  });
});
