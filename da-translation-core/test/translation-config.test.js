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
import { parseSheet } from '../src/sheet.js';
import {
  parseTranslationSheet, toTranslationSheet, validateTables, routingFor, checkTranslation,
} from '../src/translation-config.js';

describe('translation config', () => {
  it('parses own tables', () => {
    const parsed = parseTranslationSheet(parseSheet(sheet({
      connectors: [{ id: 'sample' }],
      routing: [{ language: '*', connector: 'sample' }, { language: 'de', connector: 'other' }],
      'dnt-content-rules': [{ content: 'Acme' }],
    })));
    expect(parsed.pointer).to.equal(null);
    expect(parsed.tables.connectors).to.deep.equal([{ id: 'sample' }]);
    expect(parsed.tables.routing).to.have.length(2);
    expect(parsed.tables['dnt-content-rules']).to.deep.equal([{ content: 'Acme' }]);
    expect(parsed.tables.credentials).to.deep.equal([]);
  });

  it('parses a pointer and ignores other tables with a flag', () => {
    const parsed = parseTranslationSheet(parseSheet(sheet({
      use: [{ site: 'Shared' }], connectors: [{ id: 'sample' }],
    })));
    expect(parsed.pointer).to.equal('shared');
    expect(parsed.tables).to.deep.equal({});
    expect(parsed.ignoredTables).to.equal(true);
  });

  it('treats a missing file as empty', () => {
    expect(parseTranslationSheet(null)).to.deep.equal({ pointer: null, tables: {}, ignoredTables: false });
  });

  it('serializes a pointer or tables', () => {
    expect(toTranslationSheet({ use: 'shared' })).to.deep.equal({ names: ['use'], tabs: { use: [{ site: 'shared' }] } });
    const own = toTranslationSheet({ connectors: [{ id: 'sample' }] });
    expect(own.names).to.deep.equal(['connectors']);
    expect(own.tabs.routing).to.deep.equal([]);
  });

  it('validates table names and the pointer site', () => {
    expect(validateTables({ connectors: [] })).to.deep.equal([]);
    expect(validateTables({ bogus: [] })).to.have.length(1);
    expect(validateTables({ use: 'Bad Site' })).to.have.length(1);
  });

  it('routes by exact tag, base language, then the wildcard', () => {
    const tables = {
      routing: [
        { language: '*', connector: 'star' },
        { language: 'de', connector: 'base' },
        { language: 'de-AT', connector: 'exact' },
      ],
    };
    expect(routingFor(tables, 'de-AT').connector).to.equal('exact');
    expect(routingFor(tables, 'de-CH').connector).to.equal('base');
    expect(routingFor(tables, 'fr').connector).to.equal('star');
    expect(routingFor({ routing: [] }, 'fr')).to.equal(null);
  });
});

describe('translation checks', () => {
  const location = { id: 's:/de', site: 's', language: 'de' };
  const effective = (tables) => ({ ok: true, tables, issues: [] });

  it('reports translation-not-configured without a routing row', () => {
    const [entry] = checkTranslation({ location, effective: effective({ routing: [] }) });
    expect(entry).to.include({ code: 'translation-not-configured', level: 'error', locationId: 's:/de' });
  });

  it('reports connector-not-allowed when the routed connector is not listed', () => {
    const [entry] = checkTranslation({
      location, effective: effective({ routing: [{ language: '*', connector: 'x' }], connectors: [{ id: 'y' }] }),
    });
    expect(entry.code).to.equal('connector-not-allowed');
  });

  it('is clean for a configured connector', () => {
    const tables = { routing: [{ language: '*', connector: 'x' }], connectors: [{ id: 'x' }] };
    expect(checkTranslation({ location, effective: effective(tables) })).to.deep.equal([]);
  });

  it('reports secret-missing when a manifest needs a credential that is not set', () => {
    const tables = {
      routing: [{ language: '*', connector: 'x' }],
      connectors: [{ id: 'x' }],
      credentials: [{ connector: 'x', field: 'other', sealed: '{}' }],
    };
    const manifests = { x: { credentials: [{ name: 'apiKey', required: true }, { name: 'other', required: false }] } };
    const [entry] = checkTranslation({ location, effective: effective(tables), manifests });
    expect(entry.code).to.equal('secret-missing');
    tables.credentials.push({ connector: 'x', field: 'apiKey', sealed: '{"kid":"1"}' });
    expect(checkTranslation({ location, effective: effective(tables), manifests })).to.deep.equal([]);
  });

  it('turns an unreadable config into a warning', () => {
    const [entry] = checkTranslation({ location, effective: { ok: false, unreadable: true, issues: [] } });
    expect(entry).to.include({ code: 'translation-config-unreadable', level: 'warning' });
  });

  it('passes chain and pointer errors to the location', () => {
    const fault = { level: 'error', code: 'translation-config-chain', site: 's', message: 'x' };
    const [entry] = checkTranslation({ location, effective: { ok: false, issues: [fault] } });
    expect(entry).to.include({ code: 'translation-config-chain', locationId: 's:/de' });
  });
});
