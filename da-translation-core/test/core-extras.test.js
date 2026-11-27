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
  expect, createFakeDa, makeCore, sheet, page, LOC, TRANS,
} from './helpers.js';

const ROWS = [
  { path: '/en', language: 'en-US' },
  { path: '/de', language: 'de', source: '/en', modes: 'translate' },
  { path: '/fr', language: 'fr', source: '/en', modes: 'translate' },
];

function world() {
  const da = createFakeDa({ sites: { global: {} } });
  da.seed('global', LOC, sheet({ locations: ROWS }));
  da.seed('global', TRANS, sheet({
    connectors: [{ id: 'sample' }],
    routing: [{ language: '*', connector: 'sample' }],
    options: [{ connector: 'sample', key: 'project', value: 'demo' }, { connector: 'other', key: 'x', value: 'y' }],
  }));
  return da;
}

describe('translation.testConnection', () => {
  it('calls languages() with the site options, scoped to the writable target locations', async () => {
    const da = world();
    da.deny('global', '/fr', { write: false });
    const calls = [];
    const connectors = {
      manifests: async () => ({ ok: true, connectors: {} }),
      call: async (call) => { calls.push(call); return { ok: true, result: { pairs: 'any' }, warnings: [] }; },
    };
    const core = await makeCore(da, { connectors });
    const result = await core.translation.testConnection('global', 'sample');
    expect(result).to.deep.include({ ok: true });
    expect(result.languages).to.deep.equal({ pairs: 'any' });
    expect(calls).to.deep.equal([{
      connector: 'sample', method: 'languages', input: { options: { project: 'demo' } }, scope: { site: 'global', locations: ['/de'] },
    }]);
  });

  it('returns forbidden-target when no target location is writable', async () => {
    const da = world();
    da.deny('global', '/de', { write: false });
    da.deny('global', '/fr', { write: false });
    const connectors = { manifests: async () => ({ ok: true, connectors: {} }), call: async () => ({ ok: true }) };
    const result = await (await makeCore(da, { connectors })).translation.testConnection('global', 'sample');
    expect(result.error.code).to.equal('forbidden-target');
  });

  it('refuses a connector that is not on the allowlist, and works without a host', async () => {
    const connectors = { manifests: async () => ({ ok: true, connectors: {} }), call: async () => ({ ok: true }) };
    const core = await makeCore(world(), { connectors });
    expect((await core.translation.testConnection('global', 'other')).error.code).to.equal('connector-not-allowed');
    expect((await (await makeCore(world())).translation.testConnection('global', 'sample')).error.code).to.equal('connector-unavailable');
  });

  it('passes a host error through', async () => {
    const connectors = {
      manifests: async () => ({ ok: true, connectors: {} }),
      call: async () => ({ ok: false, error: { code: 'secret-missing', message: 'no' } }),
    };
    const result = await (await makeCore(world(), { connectors })).translation.testConnection('global', 'sample');
    expect(result.error.code).to.equal('secret-missing');
  });
});

describe('translation.credentialHealth', () => {
  it('reads the gateway health for a site', async () => {
    const da = world();
    const seen = [];
    const fetch = async (url, init) => {
      if (url.startsWith('https://gw.example.com')) {
        seen.push(url);
        return new Response(JSON.stringify({ sample: { apiKey: 'set' } }));
      }
      return da.fetch(url, init);
    };
    const core = await makeCore(da, { fetch, gateway: 'https://gw.example.com/' });
    const result = await core.translation.credentialHealth({ site: 'Global' });
    expect(result.health).to.deep.equal({ sample: { apiKey: 'set' } });
    expect(seen).to.deep.equal(['https://gw.example.com/credential-health?org=org&site=global']);
  });

  it('fails without a gateway and when the gateway fails', async () => {
    expect((await (await makeCore(world())).translation.credentialHealth({ site: 'global' })).error.code).to.equal('connector-unavailable');
    const core = await makeCore(world(), { fetch: async () => new Response('', { status: 500 }), gateway: 'https://gw.example.com' });
    expect((await core.translation.credentialHealth({ site: 'global' })).error.code).to.equal('backend-error');
  });
});

describe('diffSummary', () => {
  it('reads the page and summarizes its review groups', async () => {
    const da = world();
    da.seed('global', '/de/a.html', page('<da-diff-added data-diff-group="g1" data-diff-side="local" data-diff-kind="added">Hallo</da-diff-added>'));
    da.seed('global', '/de/b.html', page('Plain'));
    const core = await makeCore(da);
    expect((await core.diffSummary('global', '/de/a.html')).summary.groups).to.have.length(1);
    expect((await core.diffSummary('global', '/de/b.html')).summary.groups).to.have.length(0);
    expect((await core.diffSummary('global', '/de/none.html')).error.code).to.equal('source-missing');
  });
});
