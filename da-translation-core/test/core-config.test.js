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
import {
  expect, createFakeDa, makeCore, sheet, LOC, TRANS, merge, canonicalize,
} from './helpers.js';
import createCore from '../src/core.js';

const GLOBAL_ROWS = [
  { path: '/en', language: 'en-US' },
  { path: '/de', language: 'de', source: '/en', modes: 'translate' },
];

const translation = (extra = {}) => sheet({
  connectors: [{ id: 'sample' }],
  routing: [{ language: '*', connector: 'sample' }],
  ...extra,
});

function world() {
  const da = createFakeDa({ sites: { global: {}, brand: { hlx6: true }, shared: {} } });
  da.seed('global', LOC, sheet({ locations: GLOBAL_ROWS, meta: [{ key: 'version', value: '1' }] }));
  da.seed('global', TRANS, translation());
  da.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'en-US', source: 'global:/en' }] }));
  return da;
}

describe('construction', () => {
  it('requires org, fetch, merge and a canonicalizer', () => {
    const da = createFakeDa();
    const base = { org: 'o', fetch: da.fetch, allowlist: '*' };
    expect(() => createCore()).to.throw(TypeError);
    expect(() => createCore({ ...base, allowlist: undefined })).to.throw(/allowlist/);
    expect(() => createCore({ ...base, allowlist: 'org' })).to.throw(/allowlist/);
    expect(() => createCore(base)).to.throw(/merge/);
    expect(() => createCore({ ...base, merge })).to.throw(/canonicalize/);
    expect(() => createCore({ ...base, merge, parser: { canonicalize } })).to.not.throw();
    expect(() => createCore({ ...base, allowlist: ['o'], merge, canonicalize })).to.not.throw();
  });

  it('leaves the C2 methods unimplemented, with a code', async () => {
    const core = await makeCore(createFakeDa());
    expect((await core.plan({ action: 'copy', pages: [] })).error.code).to.equal('not-implemented');

    expect((await core.config.migrate('x')).error.code).to.equal('not-implemented');
  });

  it('turns a thrown backend error into backend-error', async () => {
    const core = await makeCore(createFakeDa(), { fetch: async () => { throw new Error('offline'); } });
    const result = await core.config.read('global');
    expect(result.ok).to.equal(false);
    expect(result.error.code).to.equal('backend-error');
  });
});

describe('config.read', () => {
  it('reads rows, locations, the ETag and the issues of a site', async () => {
    const da = world();
    const core = await makeCore(da);
    const result = await core.config.read('Global');
    expect(result.ok).to.equal(true);
    expect(result.rows).to.deep.equal(GLOBAL_ROWS);
    expect(result.locations.map((entry) => entry.id)).to.deep.equal(['global:/en', 'global:/de']);
    expect(result.etag).to.match(/^"[0-9a-f]{32}"$/);
    expect(result.issues).to.deep.equal([]);
    expect(result.locations.every((entry) => entry.valid)).to.equal(true);
  });

  it('treats a missing file as an empty config', async () => {
    const core = await makeCore(world());
    const result = await core.config.read('shared');
    expect(result).to.include({ ok: true, exists: false });
    expect(result.rows).to.deep.equal([]);
    expect(result.etag).to.equal(null);
  });

  it('reads a Helix 6 site', async () => {
    const core = await makeCore(world());
    const result = await core.config.read('brand');
    expect(result.locations[0]).to.include({ id: 'brand:/', source: 'global:/en', resolved: true });
  });

  it('degrades to a warning when the source site config is unreadable', async () => {
    const da = world();
    da.deny('global', '/.da', { read: false });
    const core = await makeCore(da);
    const result = await core.config.read('brand');
    expect(result.issues.map((entry) => entry.code)).to.deep.equal(['source-unresolved']);
    expect(result.locations[0]).to.include({ valid: true, resolved: false });
  });

  it('reports unknown-source when the source site has no such location', async () => {
    const da = world();
    da.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'en', source: 'global:/nope' }] }));
    const result = await (await makeCore(da)).config.read('brand');
    expect(result.issues[0]).to.include({ code: 'unknown-source', level: 'error' });
    expect(result.locations[0].valid).to.equal(false);
  });

  it('refuses an unknown config version', async () => {
    const da = world();
    da.seed('global', LOC, sheet({ locations: [], meta: [{ key: 'version', value: '2' }] }));
    const result = await (await makeCore(da)).config.read('global');
    expect(result.ok).to.equal(false);
    expect(result.error.code).to.equal('config-invalid');
  });

  it('refuses a config the user cannot read', async () => {
    const da = world();
    da.deny('global', '/.da', { read: false });
    const result = await (await makeCore(da)).config.read('global');
    expect(result.error.code).to.equal('config-invalid');
  });

  it('caches reads per session until cleared', async () => {
    const da = world();
    const core = await makeCore(da);
    await core.config.read('global');
    const count = da.requests.length;
    await core.config.read('global');
    expect(da.requests.length).to.equal(count);
    core.clearCache();
    await core.config.read('global');
    expect(da.requests.length).to.be.greaterThan(count);
  });
});

describe('translation checks in config.read', () => {
  it('blocks only translate on a location without routing', async () => {
    const da = world();
    da.seed('global', TRANS, sheet({ connectors: [{ id: 'sample' }], routing: [] }));
    const result = await (await makeCore(da)).config.read('global');
    const entry = result.issues.find((item) => item.code === 'translation-not-configured');
    expect(entry).to.include({ locationId: 'global:/de', level: 'error' });
    const location = result.locations.find((item) => item.id === 'global:/de');
    expect(location).to.include({ valid: true, translateBlocked: true });
  });

  it('flags a connector that is not on the allowlist', async () => {
    const da = world();
    da.seed('global', TRANS, sheet({ connectors: [{ id: 'other' }], routing: [{ language: '*', connector: 'sample' }] }));
    const result = await (await makeCore(da)).config.read('global');
    expect(result.issues.map((item) => item.code)).to.include('connector-not-allowed');
  });

  it('follows a pointer to a shared config', async () => {
    const da = world();
    da.seed('global', TRANS, sheet({ use: [{ site: 'shared' }] }));
    da.seed('shared', TRANS, translation());
    const core = await makeCore(da);
    expect((await core.config.read('global')).issues).to.deep.equal([]);
    const effective = await core.translation.read('global');
    expect(effective).to.include({ ok: true, scope: 'shared', configSite: 'shared' });
    expect(effective.tables.connectors).to.deep.equal([{ id: 'sample' }]);
  });

  it('reports a chained pointer, a self pointer, and a pointer to a site without config', async () => {
    const chained = world();
    chained.seed('global', TRANS, sheet({ use: [{ site: 'shared' }] }));
    chained.seed('shared', TRANS, sheet({ use: [{ site: 'brand' }] }));
    expect((await (await makeCore(chained)).config.read('global')).issues.map((item) => item.code))
      .to.include('translation-config-chain');

    const self = world();
    self.seed('global', TRANS, sheet({ use: [{ site: 'global' }] }));
    expect((await (await makeCore(self)).config.read('global')).issues.map((item) => item.code))
      .to.include('translation-config-invalid-pointer');

    const unknown = world();
    unknown.seed('global', TRANS, sheet({ use: [{ site: 'shared' }] }));
    expect((await (await makeCore(unknown)).config.read('global')).issues.map((item) => item.code))
      .to.include('translation-config-invalid-pointer');
  });

  it('warns when a pointer file also has tables', async () => {
    const da = world();
    da.seed('global', TRANS, sheet({ use: [{ site: 'shared' }], connectors: [{ id: 'x' }] }));
    da.seed('shared', TRANS, translation());
    const result = await (await makeCore(da)).config.read('global');
    const entry = result.issues.find((item) => item.code === 'translation-config-pointer-ignored-tables');
    expect(entry.level).to.equal('warning');
  });

  it('warns when the translation config is unreadable', async () => {
    const da = world();
    da.deny('global', TRANS, { read: false });
    const result = await (await makeCore(da)).config.read('global');
    expect(result.issues.find((item) => item.code === 'translation-config-unreadable').level).to.equal('warning');
  });

  it('reports secret-missing when the connector manifest requires a credential', async () => {
    const da = world();
    const connectors = {
      manifests: async () => new Promise((resolve) => { setTimeout(() => resolve({ ok: true, connectors: { sample: { credentials: [{ name: 'apiKey', required: true }] } } }), 5); }),
    };
    const core = await makeCore(da, { connectors });
    const result = await core.config.read('global');
    expect(result.issues.map((item) => item.code)).to.include('secret-missing');
  });
});

describe('credential health in config.read', () => {
  it('warns secret-key-deprecated for a key being retired, and errors for a retired key', async () => {
    const da = world();
    const asked = [];
    const fetch = async (url, init) => {
      if (url.startsWith('https://gw.example.com/credential-health')) {
        asked.push(url);
        return new Response(JSON.stringify({ connectors: { sample: { apiKey: { status: 'set', kid: '1', retireDate: '2027-01-01' } } } }));
      }
      return da.fetch(url, init);
    };
    const core = await makeCore(da, { fetch, gateway: 'https://gw.example.com' });
    const result = await core.config.read('global');
    const entry = result.issues.find((item) => item.code === 'secret-key-deprecated');
    expect(entry).to.include({ level: 'warning', locationId: 'global:/de' });
    expect(asked).to.deep.equal(['https://gw.example.com/credential-health?org=org&site=global']);
    const retired = await makeCore(da, {
      gateway: 'https://gw.example.com',
      fetch: async (url, init) => (url.startsWith('https://gw.example.com') ? new Response(JSON.stringify({ connectors: { sample: { apiKey: { status: 'set', keyRetired: true, retireDate: '2026-01-01' } } } })) : da.fetch(url, init)),
    });
    const second = await retired.config.read('global');
    expect(second.issues.find((item) => item.code === 'secret-key-retired').level).to.equal('error');
    expect(second.locations.find((item) => item.id === 'global:/de')).to.include({ valid: true, translateBlocked: true });
  });

  it('reads the health of the config site when the config is shared, and ignores a failing gateway', async () => {
    const da = world();
    da.seed('global', TRANS, sheet({ use: [{ site: 'shared' }] }));
    da.seed('shared', TRANS, translation());
    const asked = [];
    const core = await makeCore(da, {
      gateway: 'https://gw.example.com',
      fetch: async (url, init) => {
        if (url.startsWith('https://gw.example.com')) {
          asked.push(url);
          return new Response('', { status: 500 });
        }
        return da.fetch(url, init);
      },
    });
    const result = await core.config.read('global');
    expect(result.issues.map((item) => item.code)).to.not.include('secret-key-deprecated');
    expect(asked).to.deep.equal(['https://gw.example.com/credential-health?org=org&site=shared']);
  });
});

describe('config.validate', () => {
  it('validates edited rows without writing', async () => {
    const da = world();
    const core = await makeCore(da);
    const before = da.requests.filter((entry) => entry.method === 'PUT').length;
    const result = await core.config.validate('global', [
      ...GLOBAL_ROWS, { path: '/xx', language: 'nope' },
    ]);
    expect(result.ok).to.equal(true);
    expect(result.issues.map((item) => item.code)).to.include('invalid-language');
    expect(result.locations.find((item) => item.id === 'global:/xx').valid).to.equal(false);
    expect(da.requests.filter((entry) => entry.method === 'PUT')).to.have.length(before);
  });
});

describe('config.write', () => {
  it('writes the rows with If-Match and a version meta row, keeping other tabs', async () => {
    const da = world();
    da.seed('global', LOC, sheet({
      locations: GLOBAL_ROWS, meta: [{ key: 'migratedFrom', value: 'loc' }], notes: [{ a: '1' }],
    }));
    const core = await makeCore(da);
    const read = await core.config.read('global');
    const rows = [...GLOBAL_ROWS, { path: '/fr', language: 'fr', source: '/en', modes: 'copy' }];
    const result = await core.config.write('global', rows, { etag: read.etag });
    expect(result.ok).to.equal(true);
    const put = da.requests.filter((entry) => entry.method === 'PUT').at(-1);
    expect(put.headers['if-match']).to.equal(read.etag);
    expect(put.headers['content-type']).to.equal('application/json');
    const saved = JSON.parse(da.read('global', LOC));
    expect(saved.locations.data).to.have.length(3);
    expect(saved.meta.data).to.deep.include({ key: 'version', value: '1' });
    expect(saved.meta.data).to.deep.include({ key: 'migratedFrom', value: 'loc' });
    expect(saved.notes.data).to.deep.equal([{ a: '1' }]);
    const again = await core.config.read('global');
    expect(again.rows).to.have.length(3);
    expect(again.etag).to.equal(result.etag);
  });

  it('stores normalized rows with the data model column names', async () => {
    const da = world();
    const core = await makeCore(da);
    const read = await core.config.read('global');
    const rows = [
      { path: '/en', language: 'en-us', label: ' English ' },
      { ' PATH ': 'de/', Language: 'DE', Source: '/en/', Modes: 'Translate, copy,translate', conflict_behaviors: 'MERGE', extra: 'keep' },
      { path: '', language: '' },
    ];
    const result = await core.config.write('global', rows, { etag: read.etag });
    expect(result.ok, JSON.stringify(result)).to.equal(true);
    const saved = JSON.parse(da.read('global', LOC)).locations.data;
    expect(saved).to.deep.equal([
      { path: '/en', language: 'en-US', label: 'English' },
      {
        path: '/de', language: 'de', source: '/en', modes: 'translate,copy', conflictBehaviors: 'merge', extra: 'keep',
      },
    ]);
  });

  it('creates the file with If-None-Match when there is none', async () => {
    const da = world();
    const core = await makeCore(da);
    const result = await core.config.write('shared', [{ path: '/', language: 'en' }], { etag: null });
    expect(result.ok).to.equal(true);
    expect(da.requests.filter((entry) => entry.method === 'PUT').at(-1).headers['if-none-match']).to.equal('*');
  });

  it('refuses with config-conflict when the file changed since it was read', async () => {
    const da = world();
    const core = await makeCore(da);
    const read = await core.config.read('global');
    da.seed('global', LOC, sheet({ locations: [{ path: '/en', language: 'en' }] }));
    core.clearCache();
    const result = await core.config.write('global', GLOBAL_ROWS, { etag: read.etag });
    expect(result.error.code).to.equal('config-conflict');
  });

  it('maps a 412 from the write to config-conflict', async () => {
    const da = world();
    const core = await makeCore(da);
    const read = await core.config.read('global');
    da.state.fail = (url, init) => (init.method === 'PUT' ? new Response('', { status: 412 }) : null);
    expect((await core.config.write('global', GLOBAL_ROWS, { etag: read.etag })).error.code).to.equal('config-conflict');
  });

  it('refuses rows with errors and writes nothing', async () => {
    const da = world();
    const core = await makeCore(da);
    const read = await core.config.read('global');
    const result = await core.config.write('global', [{ path: '/en', language: 'english' }], { etag: read.etag });
    expect(result.error.code).to.equal('config-invalid');
    expect(result.error.details.issues[0].code).to.equal('invalid-language');
    expect(da.requests.filter((entry) => entry.method === 'PUT')).to.have.length(0);
  });

  it('refuses without write access', async () => {
    const da = world();
    const core = await makeCore(da);
    const read = await core.config.read('global');
    da.deny('global', '/.da/loc/config', { write: false });
    expect((await core.config.write('global', GLOBAL_ROWS, { etag: read.etag })).error.code).to.equal('no-config-write');
  });

  it('works on a Helix 6 site', async () => {
    const da = world();
    const core = await makeCore(da);
    const read = await core.config.read('brand');
    const result = await core.config.write('brand', [{ path: '/', language: 'en-US', source: 'global:/en' }], { etag: read.etag });
    expect(result.ok).to.equal(true);
    expect(da.requests.at(-3).url).to.include('api.aem.live');
  });
});

describe('translation read and write', () => {
  it('writes own tables with sealed credentials as JSON and reads them back', async () => {
    const da = world();
    const core = await makeCore(da);
    const sealed = JSON.stringify({ kid: '1', iv: 'a', ct: 'b' });
    const result = await core.translation.write({ site: 'shared' }, {
      connectors: [{ id: 'sample' }],
      routing: [{ language: '*', connector: 'sample' }],
      credentials: [{ connector: 'sample', field: 'apiKey', sealed }],
    }, { etag: null });
    expect(result.ok).to.equal(true);
    expect(da.requests.filter((entry) => entry.method === 'PUT').at(-1).headers['if-none-match']).to.equal('*');
    const read = await core.translation.read('shared');
    expect(read.tables.credentials[0].sealed).to.equal(sealed);
    expect(read.scope).to.equal('site');
  });

  it('stores normalized translation tables', async () => {
    const da = world();
    const core = await makeCore(da);
    await core.translation.write({ site: 'shared' }, {
      connectors: [{ ID: ' sample ' }],
      routing: [{ Language: '*', CONNECTOR: 'sample' }],
      credentials: [{ connector: 'sample', field: 'k', sealed: { kid: '1', iv: 'a', ct: 'b' } }],
    }, { etag: null });
    const saved = JSON.parse(da.read('shared', TRANS));
    expect(saved.connectors.data).to.deep.equal([{ id: 'sample' }]);
    expect(saved.routing.data).to.deep.equal([{ language: '*', connector: 'sample' }]);
    expect(JSON.parse(saved.credentials.data[0].sealed)).to.deep.equal({ kid: '1', iv: 'a', ct: 'b' });
  });

  it('canonicalizes routing languages and gives context paths a leading slash', async () => {
    const da = world();
    const core = await makeCore(da);
    await core.translation.write({ site: 'shared' }, {
      connectors: [{ id: 'sample' }],
      routing: [{ language: 'de-at', connector: 'sample' }, { language: '*', connector: 'sample' }],
      context: [{ connector: 'sample', name: 'brief', path: 'briefs/campaign.json' }],
    }, { etag: null });
    const saved = JSON.parse(da.read('shared', TRANS));
    expect(saved.routing.data.map((row) => row.language)).to.deep.equal(['de-AT', '*']);
    expect(saved.context.data[0].path).to.equal('/briefs/campaign.json');
  });

  it('writes a pointer, and refuses a self pointer or an unknown table', async () => {
    const da = world();
    const core = await makeCore(da);
    const current = await core.translation.read('global');
    expect((await core.translation.write({ site: 'global' }, { use: 'shared' }, { etag: current.etags.own })).ok).to.equal(true);
    expect((await core.translation.write({ site: 'global' }, { use: 'global' })).error.code).to.equal('config-invalid');
    expect((await core.translation.write({ site: 'global' }, { bogus: [] })).error.code).to.equal('config-invalid');
  });

  it('maps conflicts and missing write access', async () => {
    const da = world();
    const core = await makeCore(da);
    da.state.fail = (url, init) => (init.method === 'PUT' ? new Response('', { status: 412 }) : null);
    expect((await core.translation.write({ site: 'global' }, { connectors: [] }, { etag: '"x"' })).error.code).to.equal('config-conflict');
    da.state.fail = null;
    da.deny('global', '/.da', { write: false });
    expect((await core.translation.write({ site: 'global' }, { connectors: [] })).error.code).to.equal('no-config-write');
  });

  it('returns translation-config-unreadable when the file is not readable', async () => {
    const da = world();
    da.deny('global', TRANS, { read: false });
    const result = await (await makeCore(da)).translation.read('global');
    expect(result.error.code).to.equal('translation-config-unreadable');
  });
});

describe('tree and location', () => {
  it('discovers targets downward across both backends', async () => {
    const core = await makeCore(world());
    const result = await core.tree();
    expect(result.partial).to.equal(false);
    expect(result.locations.map((entry) => entry.id)).to.have.members(['global:/en', 'global:/de', 'brand:/']);
    expect(result.relationships).to.deep.include({ source: 'global:/en', target: 'brand:/' });
  });

  it('marks the result partial when the org sites cannot be listed', async () => {
    const da = world();
    da.state.fail = (url) => {
      const orgList = url.pathname.startsWith('/list/org') && url.pathname.split('/').length === 3;
      const sources = url.pathname === '/org/source/';
      return orgList || sources ? new Response('', { status: 403 }) : null;
    };
    const result = await (await makeCore(da)).tree('brand');
    expect(result.partial).to.equal(true);
    expect(result.locations.map((entry) => entry.id)).to.have.members(['brand:/', 'global:/en', 'global:/de']);
  });

  it('marks the tree partial when only one backend site list fails', async () => {
    const da = world();
    da.state.fail = (url) => (url.origin === 'https://api.aem.live' && url.pathname === '/org/source/' ? new Response('', { status: 500 }) : null);
    const result = await (await makeCore(da)).tree();
    expect(result.partial).to.equal(true);
    expect(result.locations.map((entry) => entry.id)).to.include('global:/de');
  });

  it('finds the location of a page, or null, and lists its targets', async () => {
    const core = await makeCore(world());
    expect((await core.location('global', '/de/page.html')).location.id).to.equal('global:/de');
    expect((await core.location('global', '/other.html')).location).to.equal(null);
    expect((await core.targets('global', '/en/a.html')).targets.map((entry) => entry.id)).to.deep.equal(['global:/de']);
  });
});
