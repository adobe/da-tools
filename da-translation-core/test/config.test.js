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
import { parseLocations, normalizeRow, parseSource } from '../src/config.js';
import { normalizePath } from '../src/paths.js';

const parse = (rows, site = 'main') => parseLocations(rows, { site });
const codes = (result) => result.issues.map((entry) => entry.code);

describe('config parsing', () => {
  it('matches headers without case, spaces, dashes, or underscores', () => {
    const unknown = new Set();
    const fields = normalizeRow({
      PATH: '/en', ' Language ': 'en', conflict_behaviors: 'merge', Modes: 'copy', bogus: 'x',
    }, unknown);
    expect(fields).to.deep.equal({
      path: '/en', language: 'en', conflictBehaviors: 'merge', modes: 'copy',
    });
    expect([...unknown]).to.deep.equal(['bogus']);
  });

  it('warns once per unknown column', () => {
    const result = parse([{ path: '/', language: 'en', bogus: 'a' }, { path: '/de', language: 'de', bogus: 'b' }]);
    expect(codes(result).filter((code) => code === 'unknown-column')).to.have.length(1);
    expect(result.issues[0].level).to.equal('warning');
  });

  it('ignores empty rows and trims values', () => {
    const result = parse([{ path: '', language: '' }, { path: ' /en/ ', language: ' en-us ', label: ' English ' }]);
    expect(result.locations.size).to.equal(1);
    const location = result.locations.get('main:/en');
    expect(location.language).to.equal('en-US');
    expect(location.label).to.equal('English');
  });

  it('defaults the path to the whole site and adds a leading slash', () => {
    expect(parse([{ language: 'en' }]).locations.has('main:/')).to.equal(true);
    expect(parse([{ path: 'en/uk/', language: 'en-GB' }]).locations.has('main:/en/uk')).to.equal(true);
  });

  it('lowercases sites, modes and behaviors, de-duplicates in order', () => {
    const result = parse([{
      path: '/de', language: 'de', source: 'GLOBAL:/en', modes: 'Translate, copy,translate', conflictBehaviors: 'MERGE,overwrite,merge',
    }]);
    const location = result.locations.get('main:/de');
    expect(location.source).to.equal('global:/en');
    expect(location.modes).to.deep.equal(['translate', 'copy']);
    expect(location.conflictBehaviors).to.deep.equal(['merge', 'overwrite']);
  });

  it('defaults modes and conflict behaviors for rows with a source', () => {
    const location = parse([{ path: '/de', language: 'de', source: '/en' }]).locations.get('main:/de');
    expect(location.source).to.equal('main:/en');
    expect(location.modes).to.deep.equal(['copy']);
    expect(location.conflictBehaviors).to.deep.equal(['smart-overwrite']);
  });

  it('drops rows with an invalid path and reports invalid-path', () => {
    ['/.da/loc', '/a/../b', '/a b', '/x/./y'].forEach((path) => {
      const result = parse([{ path, language: 'en' }]);
      expect(result.locations.size, path).to.equal(0);
      expect(codes(result)).to.include('invalid-path');
    });
  });

  it('reports invalid-language and keeps the location, marked as an error', () => {
    const result = parse([{ path: '/en', language: 'english' }]);
    expect(result.locations.size).to.equal(1);
    const [entry] = result.issues;
    expect(entry).to.include({ code: 'invalid-language', level: 'error', locationId: 'main:/en' });
  });

  it('reports invalid-source and invalid-site', () => {
    expect(codes(parse([{ path: '/de', language: 'de', source: 'nowhere' }]))).to.include('invalid-source');
    expect(codes(parse([{ path: '/de', language: 'de', source: 'a/b:/en' }]))).to.include('invalid-site');
    const dropped = parse([{ path: '/de', language: 'de', source: 'Bad Site:/en' }]);
    expect(dropped.locations.size).to.equal(0);
  });

  it('reports invalid-modes (including link) and invalid-conflict-behavior', () => {
    const result = parse([{
      path: '/de', language: 'de', source: '/en', modes: 'copy,link', conflictBehaviors: 'merge,clobber',
    }]);
    expect(codes(result)).to.have.members(['invalid-modes', 'invalid-conflict-behavior']);
    const location = result.locations.get('main:/de');
    expect(location.modes).to.deep.equal(['copy']);
    expect(location.conflictBehaviors).to.deep.equal(['merge']);
  });

  it('warns when a root row sets relationship settings and ignores them', () => {
    const result = parse([{ path: '/en', language: 'en', modes: 'translate' }]);
    expect(result.issues[0]).to.include({ code: 'root-has-relationship-settings', level: 'warning' });
    expect(result.locations.get('main:/en').modes).to.deep.equal([]);
  });

  it('reports duplicate locations and keeps the first', () => {
    const result = parse([{ path: '/en', language: 'en' }, { path: '/en/', language: 'de' }]);
    expect(codes(result)).to.deep.equal(['duplicate-location']);
    expect(result.locations.get('main:/en').language).to.equal('en');
  });

  it('records the row index in issues', () => {
    const result = parse([{ path: '/en', language: 'en' }, { path: '/x y', language: 'en' }]);
    expect(result.issues[0]).to.include({ row: 1, site: 'main' });
  });
});

describe('config paths and sources', () => {
  it('normalizes paths', () => {
    expect(normalizePath('/')).to.equal('/');
    expect(normalizePath('')).to.equal('/');
    expect(normalizePath('//en//')).to.equal('/en');
    expect(normalizePath('/.hidden')).to.equal(null);
  });

  it('parses sources', () => {
    expect(parseSource('/en', 'main')).to.deep.equal({ id: 'main:/en' });
    expect(parseSource('other:/en/', 'main')).to.deep.equal({ id: 'other:/en' });
    expect(parseSource('other:', 'main')).to.deep.equal({ id: 'other:/' });
    expect(parseSource('other:/.da', 'main')).to.deep.equal({ invalid: 'source' });
    expect(parseSource(':/en', 'main')).to.deep.equal({ invalid: 'source' });
  });
});
