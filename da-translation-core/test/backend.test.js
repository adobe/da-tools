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
import { expect, createFakeDa } from './helpers.js';
import createApi from '../src/backend/index.js';
import createHelix5 from '../src/backend/helix5.js';
import createHelix6 from '../src/backend/helix6.js';
import { md5 } from '../src/backend/md5.js';
import { toAemPath, parseActions } from '../src/backend/http.js';
import { fetchFromToken, fetchFromSdk } from '../src/auth.js';

const html = '<body><main><div><p>Hi</p></div></main></body>';

describe('Helix 5 backend', () => {
  let da;
  let backend;
  beforeEach(() => {
    da = createFakeDa({ sites: { s: {} } });
    da.seed('s', '/en/index.html', html);
    backend = createHelix5({ org: 'org', fetch: da.fetch });
  });

  it('reads a page and computes the ETag as the quoted MD5 when the server sends none', async () => {
    const result = await backend.source.get({ site: 's', path: '/en/index.html' });
    expect(result).to.include({ ok: true, exists: true, text: html, etag: `"${md5(html)}"` });
    expect(result.actions).to.include({ read: true, write: true });
    expect(da.requests[0].url).to.equal('https://admin.da.live/source/org/s/en/index.html');
  });

  it('uses the ETag the server sends', async () => {
    da.state.etagOnGet = true;
    const result = await backend.source.get({ site: 's', path: '/en/index.html' });
    expect(result.etag).to.equal(`"${md5(html)}"`);
  });

  it('ignores a weak ETag and computes the strong MD5 instead', async () => {
    da.state.etagOnGet = true;
    da.state.weakEtag = true;
    expect((await backend.source.get({ site: 's', path: '/en/index.html' })).etag).to.equal(`"${md5(html)}"`);
    expect((await backend.source.stat({ site: 's', path: '/en/index.html' })).etag).to.equal(`"${md5(html)}"`);
  });

  it('reports a missing page and a forbidden page', async () => {
    expect(await backend.source.get({ site: 's', path: '/nope.html' })).to.include({ exists: false, status: 404 });
    da.deny('s', '/secret', { read: false });
    da.seed('s', '/secret/a.html', html);
    expect(await backend.source.get({ site: 's', path: '/secret/a.html' })).to.include({ exists: false, status: 403 });
  });

  it('stats with HEAD and falls back to a GET for the ETag', async () => {
    const result = await backend.source.stat({ site: 's', path: '/en/index.html' });
    expect(result.etag).to.equal(`"${md5(html)}"`);
    expect(da.requests.map((entry) => entry.method)).to.deep.equal(['HEAD', 'GET']);
    expect(result.lastModified).to.be.a('number');
  });

  it('writes with If-Match and If-None-Match', async () => {
    const created = await backend.source.put({
      site: 's', path: '/new.html', body: html, contentType: 'text/html', ifNoneMatch: '*',
    });
    expect(created).to.include({ ok: true, status: 201 });
    expect(da.requests.at(-1).headers['if-none-match']).to.equal('*');
    expect(da.requests.at(-1).method).to.equal('PUT');
    const again = await backend.source.put({
      site: 's', path: '/new.html', body: html, contentType: 'text/html', ifNoneMatch: '*',
    });
    expect(again.status).to.equal(412);
    const updated = await backend.source.put({
      site: 's', path: '/new.html', body: 'x', contentType: 'text/html', ifMatch: created.etag,
    });
    expect(updated.ok).to.equal(true);
    const stale = await backend.source.put({
      site: 's', path: '/new.html', body: 'y', contentType: 'text/html', ifMatch: created.etag,
    });
    expect(stale.status).to.equal(412);
  });

  it('lists a folder through every continuation page', async () => {
    const paged = createFakeDa({ sites: { s: {} }, pageSize: 2 });
    ['a', 'b', 'c', 'd', 'e'].forEach((name) => paged.seed('s', `/en/${name}.html`, html));
    paged.seed('s', '/en/sub/x.html', html);
    const result = await createHelix5({ org: 'org', fetch: paged.fetch }).source.list({ site: 's', path: '/en' });
    expect(result.items.map((item) => item.name)).to.deep.equal(['a.html', 'b.html', 'c.html', 'd.html', 'e.html', 'sub']);
    expect(result.items.find((item) => item.name === 'sub').isFolder).to.equal(true);
    expect(result.items[0]).to.include({ path: '/en/a.html', isFolder: false });
    expect(result.items[0].lastModified).to.be.a('number');
    expect(paged.requests.filter((entry) => entry.url.includes('/list/'))).to.have.length(3);
  });

  it('reads permissions from x-da-actions', async () => {
    expect(await backend.permissions({ site: 's', path: '/en/index.html' })).to.include({ known: true, write: true });
    da.deny('s', '/en', { write: false });
    expect(await backend.permissions({ site: 's', path: '/en/index.html' })).to.include({ known: true, write: false });
    da.deny('s', '/hidden', { read: false });
    expect(await backend.permissions({ site: 's', path: '/hidden/x.html' })).to.include({ known: true, read: false });
  });

  it('uses admin.hlx.page for status, preview and live', async () => {
    const status = await backend.aem.status({ site: 's', path: '/en/index.html' });
    expect(status.preview.status).to.equal(200);
    expect(da.requests.at(-1).url).to.equal('https://admin.hlx.page/status/org/s/main/en/');
    await backend.aem.preview({ site: 's', path: '/en/about.html' });
    expect(da.requests.at(-1)).to.include({ url: 'https://admin.hlx.page/preview/org/s/main/en/about', method: 'POST' });
    await backend.aem.publish({ site: 's', path: '/en/about.html' });
    expect(da.requests.at(-1).url).to.equal('https://admin.hlx.page/live/org/s/main/en/about');
  });

  it('deletes', async () => {
    expect((await backend.source.delete({ site: 's', path: '/en/index.html' })).ok).to.equal(true);
    expect(da.read('s', '/en/index.html')).to.equal(null);
  });
});

describe('Helix 6 backend', () => {
  let da;
  let backend;
  beforeEach(() => {
    da = createFakeDa({ sites: { s: { hlx6: true } } });
    da.seed('s', '/en/index.html', html);
    da.seed('s', '/en/sub/x.html', html);
    backend = createHelix6({ org: 'org', fetch: da.fetch });
  });

  it('reads a page through api.aem.live with the ETag from the server', async () => {
    const result = await backend.source.get({ site: 's', path: '/en/index.html' });
    expect(result).to.include({ ok: true, text: html, etag: `"${md5(html)}"` });
    expect(da.requests[0].url).to.equal('https://api.aem.live/org/sites/s/source/en/index.html');
  });

  it('stats with HEAD only', async () => {
    const result = await backend.source.stat({ site: 's', path: '/en/index.html' });
    expect(result.etag).to.be.a('string');
    expect(da.requests).to.have.length(1);
  });

  it('writes with conditions, and a PUT to a missing page with If-Match is refused', async () => {
    const miss = await backend.source.put({
      site: 's', path: '/gone.html', body: html, contentType: 'text/html', ifMatch: '"x"',
    });
    expect(miss.status).to.equal(412);
    const created = await backend.source.put({
      site: 's', path: '/new.json', body: '{}', contentType: 'application/json', ifNoneMatch: '*',
    });
    expect(created.ok).to.equal(true);
    expect(da.requests.at(-1).headers['content-type']).to.equal('application/json');
    expect(da.requests.at(-1).url).to.equal('https://api.aem.live/org/sites/s/source/new.json');
  });

  it('lists a folder with a trailing slash and maps entries', async () => {
    const result = await backend.source.list({ site: 's', path: '/en' });
    expect(da.requests[0].url).to.equal('https://api.aem.live/org/sites/s/source/en/');
    expect(result.items.map((item) => [item.path, item.isFolder])).to.deep.equal([
      ['/en/index.html', false], ['/en/sub', true],
    ]);
    expect(result.items[0].lastModified).to.be.a('number');
    const root = await backend.source.list({ site: 's', path: '/' });
    expect(da.requests.at(-1).url).to.equal('https://api.aem.live/org/sites/s/source/');
    expect(root.items[0].path).to.equal('/en');
    expect((await backend.source.list({ site: 's', path: '/missing' })).ok).to.equal(false);
  });

  it('reads permissions from the status API', async () => {
    expect(await backend.permissions({ site: 's', path: '/en' })).to.include({ known: true, write: true });
    da.deny('s', '/en', { write: false });
    expect(await backend.permissions({ site: 's', path: '/en' })).to.include({ known: true, write: false });
    expect(da.requests.at(-1).url).to.equal('https://api.aem.live/org/sites/s/status/en');
  });

  it('uses api.aem.live for preview and live', async () => {
    await backend.aem.preview({ site: 's', path: '/en/index.html' });
    expect(da.requests.at(-1)).to.include({ url: 'https://api.aem.live/org/sites/s/preview/en/', method: 'POST' });
    await backend.aem.publish({ site: 's', path: '/en/about.html' });
    expect(da.requests.at(-1).url).to.equal('https://api.aem.live/org/sites/s/live/en/about');
  });
});

describe('api', () => {
  it('picks the backend per site through the ping and caches it', async () => {
    const da = createFakeDa({ sites: { old: {}, fresh: { hlx6: true } } });
    const api = createApi({ org: 'org', fetch: da.fetch });
    expect((await api.backend('old')).kind).to.equal('helix5');
    expect((await api.backend('fresh')).kind).to.equal('helix6');
    await api.backend('fresh');
    expect(da.requests.filter((entry) => entry.url.includes('/ping/'))).to.have.length(2);
    expect(da.requests[0].url).to.equal('https://admin.hlx.page/ping/org/old');
  });

  it('accepts an override for detection', async () => {
    const da = createFakeDa({ sites: { s: {} } });
    const api = createApi({ org: 'org', fetch: da.fetch, hlx6: async () => true });
    expect((await api.backend('s')).kind).to.equal('helix6');
    expect(da.requests).to.have.length(0);
  });

  it('does not cache a failed detection', async () => {
    let calls = 0;
    const api = createApi({
      org: 'org',
      fetch: async () => {
        calls += 1;
        if (calls === 1) throw new Error('offline');
        return new Response('', { headers: {} });
      },
    });
    let failed = false;
    await api.backend('s').catch(() => { failed = true; });
    expect(failed).to.equal(true);
    expect((await api.backend('s')).kind).to.equal('helix5');
  });

  it('lists the sites of both backends and hides dot folders', async () => {
    const da = createFakeDa({ sites: { old: {}, fresh: { hlx6: true } } });
    const api = createApi({ org: 'org', fetch: da.fetch });
    const result = await api.listSites();
    expect(result).to.include({ ok: true });
    expect(result.sites).to.have.members(['old', 'fresh']);
  });

  it('marks the listing partial when one backend fails', async () => {
    const da = createFakeDa({ sites: { old: {}, fresh: { hlx6: true } } });
    da.state.fail = (url) => (url.origin === 'https://api.aem.live' ? new Response('', { status: 500 }) : null);
    const result = await createApi({ org: 'org', fetch: da.fetch }).listSites();
    expect(result).to.include({ ok: true, partial: true });
    expect(result.sites).to.deep.equal(['old']);
    const rejected = createFakeDa({ sites: { old: {} } });
    rejected.state.fail = (url) => {
      if (url.origin === 'https://admin.da.live') throw new Error('offline');
      return null;
    };
    expect(await createApi({ org: 'org', fetch: rejected.fetch }).listSites()).to.include({ partial: true });
    const full = createFakeDa({ sites: { old: {} } });
    expect(await createApi({ org: 'org', fetch: full.fetch }).listSites()).to.include({ partial: false });
  });

  it('reports a failed listing', async () => {
    const api = createApi({ org: 'org', fetch: async () => new Response('', { status: 403 }) });
    expect(await api.listSites()).to.include({ ok: false, status: 403 });
  });
});

describe('backend helpers', () => {
  it('maps DA paths to AEM paths', () => {
    expect(toAemPath('/en/about.html')).to.equal('/en/about');
    expect(toAemPath('/index.html')).to.equal('/');
    expect(toAemPath('/en/index.html')).to.equal('/en/');
    expect(toAemPath('/en/data.json')).to.equal('/en/data.json');
  });

  it('parses x-da-actions', () => {
    expect(parseActions('/org/s/a.html=read,write')).to.include({ read: true, write: true });
    expect(parseActions('/org/s/a.html=read')).to.include({ read: true, write: false });
    expect(parseActions(null)).to.equal(null);
  });
});

describe('auth adapters', () => {
  it('adds the token only for the allowed origins', async () => {
    const seen = [];
    const base = async (url, init) => {
      seen.push({ url, headers: new Headers(init?.headers) });
      return new Response('');
    };
    const authed = fetchFromToken('tkn', { fetch: base, origins: ['https://admin.da.live', 'https://api.aem.live'] });
    await authed('https://admin.da.live/source/o/s/a.html', { headers: { 'if-match': '"x"' } });
    await authed('https://api.aem.live/o/sites/s/status/', {});
    await authed('https://vendor.example.com/upload', {});
    expect(seen[0].headers.get('authorization')).to.equal('Bearer tkn');
    expect(seen[0].headers.get('if-match')).to.equal('"x"');
    expect(seen[0].headers.get('x-content-source-authorization')).to.equal(null);
    expect(seen[1].headers.get('x-content-source-authorization')).to.equal('Bearer tkn');
    expect(seen[2].headers.get('authorization')).to.equal(null);
  });

  it('authenticates the gateway origin when it is given', async () => {
    const seen = [];
    const base = async (url, init) => {
      seen.push(new Headers(init?.headers));
      return new Response('');
    };
    const authed = fetchFromToken('tkn', { fetch: base, gateway: 'https://gw.example.com/dev/' });
    await authed('https://gw.example.com/egress', { method: 'POST' });
    await authed('https://other.example.com/x', {});
    expect(seen[0].get('authorization')).to.equal('Bearer tkn');
    expect(seen[0].get('x-content-source-authorization')).to.equal(null);
    expect(seen[1].get('authorization')).to.equal(null);
  });

  it('wraps the SDK daFetch', async () => {
    const calls = [];
    const daFetch = async (url, init) => {
      calls.push([url, init]);
      return 'r';
    };
    const wrapped = fetchFromSdk({ daFetch });
    expect(await wrapped('https://x', { method: 'GET' })).to.equal('r');
    expect(calls[0]).to.deep.equal(['https://x', { method: 'GET' }]);
  });
});
