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
import DaMerge from '@adobe/da-merge';
import {
  expect, createFakeDa, makeCore, sheet, page, addMeta, copyOf, merge, dom, canonicalize, LOC, TRANS,
} from './helpers.js';
import { createPageAnalyzer, fingerprint } from '../src/hashing.js';
import { indexPath } from '../src/paths.js';
import { entryFromStatus } from '../src/index-store.js';

const COPY_ROWS = [
  { path: '/en', language: 'en-US' },
  { path: '/uk', language: 'en-GB', source: '/en', modes: 'copy', conflictBehaviors: 'smart-overwrite,overwrite' },
  { path: '/de', language: 'de', source: '/en', modes: 'translate' },
];

const SRC = '/en/a.html';
const UK = '/uk/a.html';
const DE = '/de/a.html';
const full = (site, path) => `/org/${site}${path}`;

function world({ brandHlx6 = false } = {}) {
  const da = createFakeDa({ sites: { global: {}, brand: { hlx6: brandHlx6 } } });
  da.seed('global', LOC, sheet({ locations: COPY_ROWS }));
  da.seed('global', TRANS, sheet({ connectors: [{ id: 'sample' }], routing: [{ language: '*', connector: 'sample' }] }));
  return da;
}

const baseline = (source, site = 'global', path = UK) => copyOf(source, { path: full(site, path), site });

async function sourceFingerprint(html) {
  const analysis = await createPageAnalyzer({
    merge, canonicalize: (value) => value,
  })(html, { site: 'global', fullPath: '/org/global/x.html', equivalentSites: ['global'] });
  return analysis.fingerprint;
}

describe('status for copy relationships', () => {
  let da;
  let core;
  beforeEach(async () => {
    da = world();
    core = await makeCore(da);
  });

  it('is root for a page in a location without a source', async () => {
    da.seed('global', SRC, page('One'));
    const result = await core.status('global', SRC);
    expect(result).to.include({ ok: true, relationState: 'root', sync: 'current', locationId: 'global:/en' });
    expect(result.source).to.equal(null);
  });

  it('is not-created when the source exists and the target does not', async () => {
    da.seed('global', SRC, page('One'));
    const result = await core.status('global', UK);
    expect(result).to.include({ relationState: 'not-created', sync: 'unknown' });
    expect(result.source).to.deep.include({ site: 'global', path: SRC });
    expect(result.actions.find((action) => action.action === 'copy').enabled).to.equal(true);
  });

  it('is not-created with source-missing when neither page exists', async () => {
    const result = await core.status('global', UK);
    expect(result).to.include({ relationState: 'not-created', sync: 'source-missing' });
    expect(result.reasons).to.include('source-missing');
    expect(result.actions.find((action) => action.action === 'copy').enabled).to.equal(false);
  });

  it('is current right after a copy', async () => {
    const source = page(['One', 'Two']);
    da.seed('global', SRC, source);
    da.seed('global', UK, await baseline(source));
    const result = await core.status('global', UK);
    expect(result).to.include({ relationState: 'copied', sync: 'current', customized: false });
    expect(result.reasons).to.deep.equal([]);
  });

  it('is behind once the source changed', async () => {
    const source = page(['One', 'Two']);
    da.seed('global', UK, await baseline(source));
    da.seed('global', SRC, page(['One', 'Two changed']));
    expect(await core.status('global', UK)).to.include({ relationState: 'copied', sync: 'behind', customized: false });
  });

  it('flags a customized copy and stays current when only the target changed', async () => {
    const source = page(['One', 'Two']);
    da.seed('global', SRC, source);
    const copied = await baseline(source);
    da.seed('global', UK, copied.replace('<p>Two</p>', '<p>Two local</p>'));
    expect(await core.status('global', UK)).to.include({ sync: 'current', customized: true });
  });

  it('marks overwrite-first relationships destructive when customized', async () => {
    const source = page('One');
    da.seed('global', SRC, source);
    da.seed('global', UK, (await baseline(source)).replace('<p>One</p>', '<p>Local</p>'));
    const copy = (await core.status('global', UK)).actions.find((action) => action.action === 'copy');
    expect(copy.destructive).to.equal(false);
    da.seed('global', LOC, sheet({
      locations: COPY_ROWS.map((row) => (row.path === '/uk' ? { ...row, conflictBehaviors: 'overwrite' } : row)),
    }));
    core.clearCache();
    expect((await core.status('global', UK)).actions.find((action) => action.action === 'copy').destructive).to.equal(true);
  });

  it('is copied with no-baseline when the target has no baseline', async () => {
    da.seed('global', SRC, page('One'));
    da.seed('global', UK, page('One'));
    const result = await core.status('global', UK);
    expect(result).to.include({ relationState: 'copied', sync: 'no-baseline', customized: null });
  });

  it('is independent when there is no baseline and no source page', async () => {
    da.seed('global', UK, page('Mine'));
    expect(await core.status('global', UK)).to.include({ relationState: 'independent', sync: 'current' });
  });

  it('is source-missing when the baseline exists and the source page was deleted', async () => {
    da.seed('global', UK, await baseline(page('One')));
    const result = await core.status('global', UK);
    expect(result).to.include({ relationState: 'copied', sync: 'source-missing' });
    expect(result.reasons).to.include('source-missing');
  });

  it('is suspended when the page carries msm-suspended, and disables copy', async () => {
    const source = page('One');
    da.seed('global', SRC, source);
    da.seed('global', UK, addMeta(await baseline(source), { 'msm-suspended': '2026-11-20T10:00:00Z|jane' }));
    const result = await core.status('global', UK);
    expect(result.relationState).to.equal('suspended');
    const copy = result.actions.find((action) => action.action === 'copy');
    expect(copy).to.include({ enabled: false });
    expect(copy.reasons).to.include('target-suspended');
    expect(result.actions.find((action) => action.action === 'resume').enabled).to.equal(true);
  });

  it('lists actions by the modes of the relationship', async () => {
    da.seed('global', SRC, page('One'));
    const names = (result) => result.actions.map((action) => action.action);
    const uk = await core.status('global', UK);
    expect(names(uk)).to.not.include('translate');
    expect(uk.actions.find((action) => action.action === 'copy').enabled).to.equal(true);
    const de = await core.status('global', DE);
    expect(names(de)).to.include('translate');
    const copy = de.actions.find((action) => action.action === 'copy');
    expect(copy).to.deep.include({ enabled: false });
    expect(copy.reasons).to.include('mode-not-allowed');
    expect(de.actions.find((action) => action.action === 'translate')).to.deep.include({ enabled: true, reasons: [] });
  });

  it('is pending-review when the target holds open review markup', async () => {
    const source = page('One');
    da.seed('global', SRC, source);
    const marked = (await baseline(source)).replace('<p>One</p>', '<da-diff-added><p>One</p></da-diff-added>');
    da.seed('global', UK, marked);
    const result = await core.status('global', UK);
    expect(result.sync).to.equal('pending-review');
    expect(result.reasons).to.include('pending-review');
  });

  it('is source-pending-review when the source holds open review markup', async () => {
    da.seed('global', SRC, page('<da-diff-added>One</da-diff-added>'));
    da.seed('global', UK, await baseline(page('One')));
    const result = await core.status('global', UK);
    expect(result.sync).to.equal('source-pending-review');
    expect(result.reasons).to.include('source-pending-review');
  });

  it('ranks translating above everything when a job is in flight', async () => {
    const source = page('One');
    da.seed('global', SRC, source);
    da.seed('global', UK, await baseline(source));
    const jobs = { find: ({ path }) => (path === UK ? { ref: { site: 'global', jobId: 'j1' }, state: 'translating', vendor: { status: 'in-progress', progress: 0.5 } } : null) };
    const withJobs = await makeCore(da, { jobs });
    const result = await withJobs.status('global', UK);
    expect(result).to.include({ sync: 'translating' });
    expect(result.job).to.deep.equal({ ref: { site: 'global', jobId: 'j1' }, state: 'translating' });
    expect(result.vendor).to.deep.equal({ status: 'in-progress', progress: 0.5 });
  });

  it('accepts a baseline written before canonical hashing, by comparing legacy hashes', async () => {
    const raw = '<body><header></header><main><div><h1 id="hello">Hello</h1><p>Text</p></div></main><footer></footer></body>';
    const rawMerge = new DaMerge({ ...dom, canonicalize: (html) => html });
    const rawHashes = await rawMerge.getBlockHashes({
      doc: rawMerge.parse(raw), site: 'global', config: { equivalentSites: ['global'] },
    });
    const canonicalHashes = await merge.getBlockHashes({
      doc: merge.parse(canonicalize(raw)), site: 'global', config: { equivalentSites: ['global'] },
    });
    expect(rawHashes.join()).to.not.equal(canonicalHashes.join());
    da.seed('global', SRC, raw);
    da.seed('global', UK, addMeta(raw, { rolloutbase: `${full('global', UK)}|${rawHashes.join(',')}` }));
    const result = await core.status('global', UK);
    expect(result).to.include({ sync: 'current', relationState: 'copied' });
  });

  it('treats a baseline for another path as no baseline', async () => {
    const source = page('One');
    da.seed('global', SRC, source);
    da.seed('global', UK, await baseline(source, 'global', '/uk/other.html'));
    expect((await core.status('global', UK)).sync).to.equal('no-baseline');
  });

  it('redacts source-side facts when the user cannot read the source', async () => {
    const source = page('One');
    da.seed('global', SRC, source);
    da.seed('global', UK, await baseline(source));
    da.deny('global', '/en', { read: false });
    const result = await core.status('global', UK);
    expect(result).to.include({ sync: 'unknown', source: null });
    expect(result.reasons).to.deep.equal(['source-not-readable']);
    expect(result.actions.find((action) => action.action === 'copy').enabled).to.equal(false);
  });

  it('shows unknown with source-not-readable when the source config is unreadable', async () => {
    const other = createFakeDa({ sites: { global: {}, brand: {} } });
    other.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'en', source: 'global:/en' }] }));
    other.seed('brand', '/a.html', page('One'));
    other.deny('global', '/.da', { read: false });
    const result = await (await makeCore(other)).status('brand', '/a.html');
    expect(result).to.include({ sync: 'unknown', source: null });
    expect(result.reasons).to.include('source-not-readable');
  });

  it('shows unknown with config-invalid for an invalid location', async () => {
    da.seed('global', LOC, sheet({ locations: [{ path: '/uk', language: 'nope', source: '/en' }, { path: '/en', language: 'en' }] }));
    da.seed('global', UK, page('One'));
    const result = await core.status('global', UK);
    expect(result).to.include({ sync: 'unknown', relationState: 'copied' });
    expect(result.reasons).to.deep.equal(['config-invalid']);
  });

  it('fails for a path outside every location', async () => {
    const result = await core.status('global', '/zz/a.html');
    expect(result.ok).to.equal(false);
    expect(result.error.code).to.equal('config-invalid');
  });

  it('fails with backend-error when the target page cannot be read', async () => {
    da.seed('global', UK, page('One'));
    da.deny('global', '/uk', { read: false });
    const result = await core.status('global', UK);
    expect(result.error).to.include({ code: 'backend-error' });
    expect(result.error.details.status).to.equal(403);
  });

  it('computes the publish state from the admin status', async () => {
    da.seed('global', SRC, page('One'));
    da.seed('global', UK, await baseline(page('One')));
    const result = await core.status('global', UK);
    expect(result.publish).to.deep.equal({ preview: 'unknown', live: 'none' });
  });

  it('works when the target site is on Helix 6', async () => {
    const six = createFakeDa({ sites: { global: {}, brand: { hlx6: true } } });
    six.seed('global', LOC, sheet({ locations: [{ path: '/en', language: 'en' }] }));
    six.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'en', source: 'global:/en' }] }));
    const source = page('One');
    six.seed('global', '/en/a.html', source);
    six.seed('brand', '/a.html', await copyOf(source, { path: '/org/brand/a.html', site: 'brand' }));
    const result = await (await makeCore(six)).status('brand', '/a.html');
    expect(result).to.include({ sync: 'current', relationState: 'copied' });
    six.seed('global', '/en/a.html', page('Two'));
    expect((await (await makeCore(six)).status('brand', '/a.html')).sync).to.equal('behind');
  });
});

describe('status for translate relationships', () => {
  let da;
  let core;
  beforeEach(async () => {
    da = world();
    core = await makeCore(da);
  });

  const translated = async (text, source) => {
    const html = await copyOf(page(text), { path: full('global', DE) });
    return addMeta(html, { translatesource: await sourceFingerprint(source) });
  };

  it('is current while the source fingerprint equals translatesource', async () => {
    const source = page(['One', 'Two']);
    da.seed('global', SRC, source);
    da.seed('global', DE, await translated(['Eins', 'Zwei'], source));
    expect(await core.status('global', DE)).to.include({ relationState: 'copied', sync: 'current', customized: false });
  });

  it('is behind once the source changed, even though the translated baseline still matches the target', async () => {
    const source = page(['One', 'Two']);
    da.seed('global', DE, await translated(['Eins', 'Zwei'], source));
    da.seed('global', SRC, page(['One', 'Two changed']));
    expect(await core.status('global', DE)).to.include({ sync: 'behind', customized: false });
  });

  it('flags local edits against the translated baseline', async () => {
    const source = page(['One']);
    da.seed('global', SRC, source);
    const html = await translated(['Eins'], source);
    da.seed('global', DE, html.replace('<p>Eins</p>', '<p>Eins lokal</p>'));
    expect(await core.status('global', DE)).to.include({ sync: 'current', customized: true });
  });

  it('is unknown, never behind, for a legacy translated page without translatesource', async () => {
    da.seed('global', SRC, page('One'));
    da.seed('global', DE, await copyOf(page('Eins'), { path: full('global', DE) }));
    const legacy = await core.status('global', DE);
    expect(legacy).to.include({ sync: 'unknown', relationState: 'copied' });
    expect(legacy.reasons).to.include('translation-baseline-missing');
    da.seed('global', SRC, page('One changed'));
    expect((await core.status('global', DE)).sync).to.equal('unknown');
  });

  it('is unknown for a legacy page with neither rolloutbase nor translatesource', async () => {
    da.seed('global', SRC, page('One'));
    da.seed('global', DE, page('Eins'));
    const result = await core.status('global', DE);
    expect(result.sync).to.equal('unknown');
    expect(result.reasons).to.include('translation-baseline-missing');
  });

  it('is independent when a translated page has no baseline and no source', async () => {
    da.seed('global', DE, page('Eins'));
    expect(await core.status('global', DE)).to.include({ relationState: 'independent' });
  });

  it('ranks pending-review above unknown', async () => {
    da.seed('global', SRC, page('One'));
    da.seed('global', DE, page('<da-diff-added>Eins</da-diff-added>'));
    expect((await core.status('global', DE)).sync).to.equal('pending-review');
  });
});

describe('status index', () => {
  let da;
  let core;
  const index = (site = 'global', location = '/uk') => JSON.parse(da.read(site, indexPath(location)));

  beforeEach(async () => {
    da = world();
    da.seed('global', SRC, page('One'));
    da.seed('global', UK, await baseline(page('One')));
    core = await makeCore(da);
  });

  it('writes the entry with fingerprints, times and ETags, in the target site', async () => {
    await core.status('global', UK);
    const saved = index();
    expect(saved).to.include({ version: 1, hashVersion: 1, configKey: 'global:/en|en-GB|copy' });
    const entry = saved.status[UK];
    expect(entry).to.include({ relationState: 'copied', sync: 'current', customized: false });
    expect(entry.srcFingerprint).to.match(/^[0-9a-f]{64}$/);
    expect(entry.tgtFingerprint).to.match(/^[0-9a-f]{64}$/);
    expect(entry.srcLM).to.be.a('number');
    expect(entry.tgtETag).to.match(/^"/);
    expect(entry.lastCopy).to.equal(null);
    expect(da.requests.filter((request) => request.url.endsWith('/uk/index.json') && request.method === 'PUT')[0].headers['if-none-match']).to.equal('*');
  });

  it('merges into an existing index with If-Match and keeps other entries and the last copy', async () => {
    const lastCopy = { at: 5, by: 'jane', jobRef: { site: 'global', jobId: 'j' }, counts: { applied: 1, keptLocal: 0, needsReview: 0 } };
    da.seed('global', indexPath('/uk'), JSON.stringify({
      version: 1,
      hashVersion: 1,
      configKey: 'global:/en|en-GB|copy',
      pending: { '/uk/z.html': { job: {} } },
      jobs: [{ ref: { site: 'global', jobId: 'j' }, items: [] }],
      status: { '/uk/other.html': { sync: 'current' }, [UK]: { lastCopy } },
    }));
    const result = await core.status('global', UK);
    expect(result.lastCopy).to.deep.equal(lastCopy);
    const saved = index();
    expect(saved.status['/uk/other.html']).to.deep.equal({ sync: 'current' });
    expect(saved.status[UK].lastCopy).to.deep.equal(lastCopy);
    expect(saved.jobs).to.have.length(1);
    expect(saved.pending['/uk/z.html']).to.exist;
    expect(da.requests.filter((request) => request.method === 'PUT').at(-1).headers['if-match']).to.be.a('string');
  });

  it('retries a lost race and merges the other writer\'s entries', async () => {
    let raced = false;
    da.state.fail = (url, init) => {
      if (!raced && init.method === 'PUT' && url.pathname.endsWith('/uk/index.json')) {
        raced = true;
        da.seed('global', indexPath('/uk'), JSON.stringify({
          version: 1, hashVersion: 1, configKey: 'global:/en|en-GB|copy', pending: {}, jobs: [], status: { '/uk/b.html': { sync: 'current' } },
        }));
        return new Response('', { status: 412 });
      }
      return null;
    };
    await core.status('global', UK);
    const saved = index();
    expect(saved.status['/uk/b.html']).to.exist;
    expect(saved.status[UK]).to.exist;
  });

  it('does not write the index again after a 403 and still answers', async () => {
    da.deny('global', '/.da/loc/index', { write: false });
    const first = await core.status('global', UK);
    expect(first.sync).to.equal('current');
    const puts = () => da.requests.filter((request) => request.method === 'PUT' && request.url.includes('/index')).length;
    const count = puts();
    await core.status('global', UK);
    expect(puts()).to.equal(count);
  });

  it('rebuilds an index whose hashVersion or configKey does not match', async () => {
    da.seed('global', indexPath('/uk'), JSON.stringify({
      version: 1, hashVersion: 0, configKey: 'old', pending: {}, jobs: [], status: { '/uk/old.html': { sync: 'behind' } },
    }));
    await core.status('global', UK);
    const saved = index();
    expect(saved.hashVersion).to.equal(1);
    expect(saved.configKey).to.equal('global:/en|en-GB|copy');
    expect(saved.status['/uk/old.html']).to.equal(undefined);
  });

  it('builds an entry from a status', () => {
    const entry = entryFromStatus({
      relationState: 'copied', sync: 'current', publish: { preview: 'none', live: 'none' }, customized: false, checkedAt: 9, lastCopy: null,
    }, { source: { analysis: { fingerprint: 'a' }, lastModified: 1, etag: '"s"' }, target: { analysis: { fingerprint: 'b' }, lastModified: 2, etag: '"t"' } });
    expect(entry).to.include({ srcFingerprint: 'a', tgtFingerprint: 'b', srcLM: 1, tgtLM: 2, srcETag: '"s"', tgtETag: '"t"', checkedAt: 9 });
  });

  it('fingerprints the ordered hashes with SHA-256', async () => {
    expect(await fingerprint(['a', 'b'])).to.equal('1eb7c54d52831bbfe8942af0b1c56b7409523a59ed6ca99c1174fef7eb32c1b5');
    expect(await fingerprint(['a', 'b'])).to.not.equal(await fingerprint(['b', 'a']));
    expect(await fingerprint([])).to.equal('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('statusMany', () => {
  let da;
  let core;
  const sources = ['a', 'b', 'c'];

  beforeEach(async () => {
    da = world();
    await Promise.all(sources.map(async (name) => {
      const source = page(`Page ${name}`);
      da.seed('global', `/en/${name}.html`, source);
      if (name !== 'c') da.seed('global', `/uk/${name}.html`, await copyOf(source, { path: full('global', `/uk/${name}.html`) }));
    }));
    core = await makeCore(da);
  });

  it('shows stale placeholders from an empty index, then refreshes in the background', async () => {
    const events = [];
    core.onStatus((event) => events.push(event));
    const result = await core.statusMany('global:/uk', { folder: '/uk' });
    expect(result.ok).to.equal(true);
    expect(result.items.map((item) => item.path)).to.have.members(['/uk/a.html', '/uk/b.html', '/uk/c.html']);
    expect(result.items.every((item) => item.stale && item.sync === 'unknown')).to.equal(true);
    expect(result.items.find((item) => item.path === '/uk/c.html').relationState).to.equal('not-created');
    expect(result.items.find((item) => item.path === '/uk/a.html').relationState).to.equal('copied');
    expect(result.stale).to.equal(3);
    const fresh = await result.done;
    expect(fresh).to.have.length(3);
    expect(events).to.have.length(1);
    expect(events[0].locationId).to.equal('global:/uk');
    expect(fresh.find((item) => item.path === '/uk/a.html')).to.include({ sync: 'current', stale: false });
    expect(JSON.parse(da.read('global', indexPath('/uk'))).status).to.have.keys(['/uk/a.html', '/uk/b.html', '/uk/c.html']);
  });

  it('serves fresh entries from the cache without reading pages', async () => {
    await (await core.statusMany('global:/uk', { folder: '/uk' })).done;
    const before = da.requests.length;
    const again = await core.statusMany('global:/uk', { folder: '/uk' });
    expect(again.stale).to.equal(0);
    expect(again.items.every((item) => !item.stale)).to.equal(true);
    expect(again.items.find((item) => item.path === '/uk/a.html').sync).to.equal('current');
    const pageReads = da.requests.slice(before).filter((request) => request.url.includes('/source/') && request.method === 'GET'
      && request.url.endsWith('.html'));
    expect(pageReads).to.have.length(0);
  });

  it('re-checks only pages whose last-modified changed', async () => {
    await (await core.statusMany('global:/uk', { folder: '/uk' })).done;
    da.seed('global', '/en/b.html', page('Page b changed'));
    const before = da.requests.length;
    const result = await core.statusMany('global:/uk', { folder: '/uk' });
    expect(result.stale).to.equal(1);
    expect(result.items.find((item) => item.path === '/uk/b.html').stale).to.equal(true);
    const fresh = await result.done;
    expect(fresh.map((item) => item.path)).to.deep.equal(['/uk/b.html']);
    expect(fresh[0].sync).to.equal('behind');
    const reads = da.requests.slice(before).filter((request) => request.method === 'GET' && request.url.endsWith('.html'));
    expect(reads.map((request) => new URL(request.url).pathname)).to.have.members(['/source/org/global/uk/b.html', '/source/org/global/en/b.html']);
  });

  it('does not refresh with refresh none, and refreshes everything with all', async () => {
    const none = await core.statusMany('global:/uk', { folder: '/uk', refresh: 'none' });
    expect(none.stale).to.equal(3);
    await none.done;
    expect(da.read('global', indexPath('/uk'))).to.equal(null);
    await (await core.statusMany('global:/uk', { folder: '/uk' })).done;
    const all = await core.statusMany('global:/uk', { folder: '/uk', refresh: 'all' });
    expect((await all.done)).to.have.length(3);
  });

  it('takes explicit paths and checks their modified times', async () => {
    const result = await core.statusMany('global:/uk', { paths: ['/uk/a.html', '/uk/c.html'] });
    expect(result.items.map((item) => item.path)).to.deep.equal(['/uk/a.html', '/uk/c.html']);
    expect((await result.done)).to.have.length(2);
    const next = await core.statusMany('global:/uk', { paths: ['/uk/a.html'] });
    expect(next.stale).to.equal(0);
  });

  it('treats an index with another configKey as stale', async () => {
    await (await core.statusMany('global:/uk', { folder: '/uk' })).done;
    da.seed('global', LOC, sheet({
      locations: COPY_ROWS.map((row) => (row.path === '/uk' ? { ...row, language: 'en-AU' } : row)),
    }));
    core.clearCache();
    const result = await core.statusMany('global:/uk', { folder: '/uk', refresh: 'none' });
    expect(result.stale).to.equal(3);
  });

  it('redacts cached source facts when the user cannot read the source location', async () => {
    await (await core.statusMany('global:/uk', { folder: '/uk' })).done;
    expect((await core.statusMany('global:/uk', { folder: '/uk' })).items[0].source).to.not.equal(null);
    da.deny('global', '/en', { read: false });
    const fresh = await makeCore(da);
    const result = await fresh.statusMany('global:/uk', { paths: ['/uk/a.html'], refresh: 'none' });
    expect(result.items[0]).to.include({ sync: 'unknown', source: null });
    expect(result.items[0].reasons).to.deep.equal(['source-not-readable']);
  });

  it('redacts cached source facts when the permission check fails or cannot tell', async () => {
    await (await core.statusMany('global:/uk', { folder: '/uk' })).done;
    const silent = await makeCore(da);
    da.state.fail = (url) => (url.pathname.startsWith('/list/org/global/en') ? new Response('[]') : null);
    const unknown = await silent.statusMany('global:/uk', { paths: ['/uk/a.html'], refresh: 'none' });
    expect(unknown.items[0]).to.include({ sync: 'unknown', source: null });
    const broken = await makeCore(da);
    da.state.fail = (url) => {
      if (url.pathname.startsWith('/list/org/global/en')) throw new Error('offline');
      return null;
    };
    const thrown = await broken.statusMany('global:/uk', { paths: ['/uk/a.html'], refresh: 'none' });
    expect(thrown.items[0]).to.include({ sync: 'unknown', source: null });
    expect(thrown.items[0].reasons).to.deep.equal(['source-not-readable']);
  });

  it('fails for an unknown location', async () => {
    expect((await core.statusMany('global:/nope')).error.code).to.equal('config-invalid');
  });

  it('refreshes publish state in bulk once it is older than five minutes', async () => {
    const clock = { now: 1700000000000 };
    const timed = await makeCore(da, { clock: () => clock.now });
    await (await timed.statusMany('global:/uk', { folder: '/uk' })).done;
    const index = () => JSON.parse(da.read('global', indexPath('/uk'))).status['/uk/a.html'];
    expect(index().publish).to.deep.equal({ preview: 'unknown', live: 'none' });
    expect(index().publishCheckedAt).to.equal(clock.now);
    da.state.published = { 'global/uk/a': { live: 1900000000000 } };
    const fresh = await timed.statusMany('global:/uk', { folder: '/uk' });
    expect(fresh.stale).to.equal(0);
    await fresh.done;
    expect(index().publish.live).to.equal('none');
    clock.now += 6 * 60 * 1000;
    const later = await timed.statusMany('global:/uk', { folder: '/uk' });
    expect(later.stale).to.equal(0);
    expect(await later.done).to.have.length(2);
    expect(index().publish.live).to.equal('current');
    expect(index().publishCheckedAt).to.equal(clock.now);
    expect(index().sync).to.equal('current');
  });

  it('keeps going when a listener throws', async () => {
    core.onStatus(() => { throw new Error('boom'); });
    const result = await core.statusMany('global:/uk', { folder: '/uk' });
    expect(await result.done).to.have.length(3);
  });

  it('unsubscribes', async () => {
    const events = [];
    const off = core.onStatus((event) => events.push(event));
    off();
    await (await core.statusMany('global:/uk', { folder: '/uk' })).done;
    expect(events).to.have.length(0);
  });

  it('lists the folder of a Helix 6 location', async () => {
    const six = createFakeDa({ sites: { global: {}, brand: { hlx6: true } } });
    six.seed('global', LOC, sheet({ locations: [{ path: '/en', language: 'en' }] }));
    six.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'en', source: 'global:/en' }] }));
    six.seed('global', '/en/x.html', page('X'));
    six.seed('brand', '/x.html', await copyOf(page('X'), { path: '/org/brand/x.html', site: 'brand' }));
    const result = await (await makeCore(six)).statusMany('brand:/', {});
    expect(result.items.map((item) => item.path)).to.deep.equal(['/x.html']);
    expect((await result.done)[0].sync).to.equal('current');
  });
});

describe('page analysis', () => {
  it('hashes canonical HTML, so raw and editor-saved forms of a page agree', async () => {
    const raw = '<body><header></header><main><div><h1 id="hello">Hello</h1><p>Text</p></div></main><footer></footer></body>';
    const editor = canonicalize(raw);
    const analyze = createPageAnalyzer({ merge, canonicalize });
    const options = { site: 's', fullPath: '/org/s/a.html', equivalentSites: ['s'] };
    const one = await analyze(raw, options);
    const two = await analyze(editor, options);
    expect(one.hashes).to.deep.equal(two.hashes);
    expect(one.rawHashes).to.not.deep.equal(one.hashes);
    expect(one.fingerprint).to.equal(two.fingerprint);
  });

  it('falls back to the raw HTML when canonicalizing throws', async () => {
    const analyze = createPageAnalyzer({ merge, canonicalize: () => { throw new Error('x'); } });
    const result = await analyze(page('One'), { site: 's', fullPath: '/org/s/a.html', equivalentSites: ['s'] });
    expect(result.hashes.length).to.be.greaterThan(0);
  });
});
