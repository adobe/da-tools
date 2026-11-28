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
  expect, page, sheet, addMeta, LOC,
} from './helpers.js';
import { setup, SRC, JOBS } from './jobs-helpers.js';
import { planFingerprint } from '../src/jobs/plan.js';

const intent = (extra = {}) => ({ action: 'translate', pages: [{ site: 'global', path: SRC }], ...extra });
const ref = (job) => ({ site: job.site, jobId: job.jobId });
const finish = async (core, job, rounds = 8) => {
  let current = job;
  for (let i = 0; i < rounds && ['running', 'paused', 'waiting'].includes(current.state); i += 1) {
    current = (await core.jobs.advance(ref(current))).job;
  }
  return current;
};
const AT = '/de-at/a.html';
const AT_KEY = `global:${AT}`;
const cascadeRows = (behaviors = 'overwrite') => [
  { path: '/en', language: 'en-US' },
  { path: '/de', language: 'de', source: '/en', modes: 'translate' },
  { path: '/de-at', language: 'de-AT', source: '/de', modes: 'copy', conflictBehaviors: behaviors },
];
const item = (job, key) => job.items.find((one) => one.key === key);

async function translatedFirst(behaviors) {
  const ctx = await setup({ rows: cascadeRows(behaviors) });
  const { plan } = await ctx.core.plan(intent());
  const { jobs: [job] } = await ctx.core.execute(plan, { confirm: true });
  await finish(ctx.core, job);
  ctx.core.clearCache();
  return ctx;
}

describe('confirmations', () => {
  it('does not overwrite a target edited after a confirmed plan, and honors a confirmation for the live ETag', async () => {
    const { core, da } = await translatedFirst('overwrite');
    da.seed('global', AT, page('Mine'));
    core.clearCache();
    const { plan } = await core.plan(intent());
    expect(item(plan, AT_KEY)).to.deep.include({ destructive: true });
    da.seed('global', AT, page('Mine, edited after the plan'));
    const { jobs: [job] } = await core.execute(plan, { confirm: true });
    const waiting = await finish(core, job);
    expect(item(waiting, AT_KEY)).to.deep.include({ state: 'pending', reasons: ['needs-confirmation'] });
    expect(da.read('global', AT)).to.include('edited after the plan');
    const live = (await (await import('../src/backend/helix5.js')).default({ org: 'org', fetch: da.fetch }).source.get({ site: 'global', path: AT })).etag;
    const done = await finish(core, (await core.jobs.advance(ref(waiting), { confirmDestructive: [{ key: AT_KEY, targetEtag: live }] })).job);
    expect(item(done, AT_KEY).state).to.equal('done');
    expect(da.read('global', AT)).to.not.include('edited after the plan');
  });

  it('does not trust a forged confirm field', async () => {
    const { core, da } = await translatedFirst('overwrite');
    da.seed('global', AT, page('Mine'));
    core.clearCache();
    const { plan } = await core.plan(intent());
    const forged = { ...plan, confirm: { required: false, message: '' } };
    expect(await planFingerprint(forged)).to.equal(plan.fingerprint);
    const result = await core.execute(forged);
    expect(result.error.code).to.equal('needs-confirmation');
    expect(da.read('global', AT)).to.include('Mine');
  });

  it('carries a confirmation into a follow-up only while the target ETag matches', async () => {
    const rows = [
      { path: '/en', language: 'en-US' },
      { path: '/de', language: 'de', source: '/en', modes: 'translate' },
    ];
    const run = async (edit) => {
      const ctx = await setup({ rows });
      ctx.da.state.sites.brand = {};
      ctx.da.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'de', source: 'global:/de', modes: 'copy', conflictBehaviors: 'overwrite' }] }));
      ctx.da.seed('brand', '/a.html', page('Brand own text'));
      const { plan } = await ctx.core.plan(intent());
      expect(item(plan, 'brand:/a.html').destructive).to.equal(true);
      const { jobs: [job] } = await ctx.core.execute(plan, { confirm: true });
      if (edit) ctx.da.seed('brand', '/a.html', page('Brand text edited meanwhile'));
      const done = await finish(ctx.core, job);
      const child = await ctx.core.jobs.get({ site: 'brand', jobId: `${job.jobId}-brand` });
      return { ...ctx, done, child: child.job, advanced: await finish(ctx.core, child.job) };
    };
    const clean = await run(false);
    expect(clean.child.confirmed).to.have.length(1);
    expect(clean.advanced.state).to.equal('done');
    expect(clean.da.read('brand', '/a.html')).to.include('WELCOME');
    const edited = await run(true);
    expect(item(edited.advanced, 'brand:/a.html')).to.deep.include({ state: 'pending', reasons: ['needs-confirmation'] });
    expect(edited.da.read('brand', '/a.html')).to.include('edited meanwhile');
  });
});

describe('execution-time checks', () => {
  it('skips a target suspended after the plan, for copy children and for translated results', async () => {
    const { core, da } = await translatedFirst('smart-overwrite');
    da.seed('global', '/de/a.html', da.read('global', '/de/a.html').replace('WELCOME', 'HELLO'));
    core.clearCache();
    const { plan } = await core.plan(intent());
    da.seed('global', AT, addMeta(da.read('global', AT), { 'msm-suspended': '2026-11-20T10:00:00Z|jane' }));
    const suspended = da.read('global', AT);
    const { jobs: [job] } = await core.execute(plan, { confirm: true });
    const done = await finish(core, job);
    expect(item(done, AT_KEY)).to.deep.include({ state: 'skipped', reasons: ['target-suspended'] });
    expect(da.read('global', AT)).to.equal(suspended);
    const second = await setup();
    const planned = (await second.core.plan(intent())).plan;
    const { jobs: [translating] } = await second.core.execute(planned);
    second.da.seed('global', '/de/a.html', addMeta(page('Eins'), { 'msm-suspended': '2026-11-20T10:00:00Z|jane' }));
    const result = await finish(second.core, translating);
    expect(result.items[0]).to.deep.include({ state: 'skipped', reasons: ['target-suspended'] });
  });

  it('marks a create item stale-plan when its target appeared after the plan', async () => {
    const { core, da } = await setup({ rows: cascadeRows('smart-overwrite') });
    const { plan } = await core.plan(intent());
    expect(item(plan, AT_KEY).expect).to.equal('create');
    const { jobs: [job] } = await core.execute(plan);
    da.seed('global', AT, page('Someone created me'));
    const done = await finish(core, job);
    expect(item(done, AT_KEY)).to.deep.include({ state: 'stale-plan' });
    expect(da.read('global', AT)).to.include('Someone created me');
  });

  it('applies the full check to a translated result whose target became destructive', async () => {
    const rows = [
      { path: '/en', language: 'en-US' },
      { path: '/de', language: 'de', source: '/en', modes: 'translate', conflictBehaviors: 'overwrite' },
    ];
    const { core, da } = await setup({ rows });
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    da.seed('global', '/de/a.html', page('Created and edited while translating'));
    const done = await finish(core, job);
    expect(done.items[0].state).to.equal('stale-plan');
    expect(da.read('global', '/de/a.html')).to.include('Created and edited');
  });
});

describe('job-in-flight', () => {
  it('re-plans a blocked item once the other job has ended, and retry accepts it', async () => {
    const { core, da } = await setup();
    const first = (await core.execute((await core.plan(intent())).plan)).jobs[0];
    core.clearCache();
    const second = (await core.execute((await core.plan(intent())).plan)).jobs[0];
    expect(second.items[0]).to.deep.include({ state: 'blocked', reasons: ['job-in-flight'] });
    expect(second.state).to.equal('waiting');
    const stillBlocked = await core.jobs.advance(ref(second));
    expect(stillBlocked.job.items[0].state).to.equal('blocked');
    const doneFirst = await finish(core, first);
    expect(doneFirst.state).to.equal('done');
    const after = await finish(core, second, 12);
    expect(after.state).to.equal('done');
    expect(after.items[0].state).to.equal('up-to-date');
    expect(after.items[0].expect).to.equal('up-to-date');
    const retried = await core.jobs.retry(ref(second));
    expect(retried.ok).to.equal(true);
    expect(da.read('global', '/de/a.html')).to.include('WELCOME');
  });
});

describe('translate follow-ups with other paths', () => {
  it('matches vendor results by the submitted id, not the record source', async () => {
    const { core, da } = await setup({
      rows: [{ path: '/en', language: 'en-US' }, { path: '/de', language: 'de', source: '/en', modes: 'translate' }],
    });
    da.state.sites.brand = {};
    da.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'fr', source: 'global:/de', modes: 'translate' }] }));
    da.seed('brand', '/.da/loc/config/translation.json', da.read('global', '/.da/loc/config/translation.json'));
    const { plan } = await core.plan(intent());
    expect(plan.items.map((one) => [one.key, one.op])).to.deep.equal([['global:/de/a.html', 'translate'], ['brand:/a.html', 'translate']]);
    const { jobs: [job] } = await core.execute(plan);
    const done = await finish(core, job);
    expect(done.followUps[0].state).to.equal('created');
    const child = (await core.jobs.get({ site: 'brand', jobId: `${job.jobId}-brand` })).job;
    expect(child.items[0].source).to.deep.include({ site: 'global', path: '/de/a.html' });
    const finished = await finish(core, child, 10);
    expect(finished.state, JSON.stringify(finished.items)).to.equal('done');
    expect(da.read('brand', '/a.html')).to.include('WELCOME');
    expect(finished.connectorJobs[0].ids).to.deep.equal({ 'brand:/a.html': 'global:/de/a.html' });
    expect(JOBS).to.be.a('string');
  });
});

const json = (status, body, headers = {}) => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const posts = (vendor) => vendor.state.calls.filter((call) => call === 'POST /jobs').length;
const counting = (vendor, answer) => {
  const seen = { posts: 0 };
  vendor.state.override = ({ method, url }) => {
    if (!(method === 'POST' && url.endsWith('/jobs'))) return null;
    seen.posts += 1;
    return answer;
  };
  return seen;
};

describe('submit outcomes', () => {
  it('stops after the first wait outcome and keeps no connector entries', async () => {
    const { core, vendor, da } = await setup();
    da.seed('global', '/en/b.html', page('B'));
    da.seed('global', '/en/c.html', page('C'));
    const seen = counting(vendor, json(429, {}, { 'retry-after': '5' }));
    const { plan } = await core.plan({ action: 'translate', pages: { site: 'global', folder: '/en', recursive: true } });
    const { jobs: [job] } = await core.execute(plan);
    expect(seen.posts).to.equal(1);
    expect(job.connectorJobs).to.deep.equal([]);
    expect(job.items.every((one) => one.state === 'pending' && one.retryAt && one.connectorRef === undefined)).to.equal(true);
  });

  it('treats a vendor 5xx on submit as ambiguous: one POST, a pending entry, and a reconcile on the next advance', async () => {
    const clock = { now: Date.now() };
    const { core, vendor, da } = await setup({ extra: { clock: () => clock.now } });
    da.state.serverNow = () => clock.now;
    const seen = counting(vendor, json(500, {}));
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(seen.posts).to.equal(1);
    expect(job.connectorJobs.map((entry) => entry.submit)).to.deep.equal(['pending']);
    expect(job.items[0].connectorRef).to.equal(0);
    const next = await core.jobs.advance(ref(job));
    expect(seen.posts).to.equal(1);
    expect(vendor.state.calls.some((call) => call.startsWith('GET /jobs'))).to.equal(true);
    expect(next.job.connectorJobs).to.have.length(1);
    clock.now += 6 * 60 * 1000;
    const late = await core.jobs.advance(ref(job));
    expect(late.job.connectorJobs.map((entry) => entry.submit)).to.deep.equal(['abandoned', 'pending']);
    expect(seen.posts).to.equal(2);
    expect(late.job.connectorJobs[1].submissionKey).to.not.equal(late.job.connectorJobs[0].submissionKey);
  });
});

describe('grouping', () => {
  it('submits pages with different target language sets separately', async () => {
    const { core, vendor, da } = await setup({
      rows: [
        { path: '/en', language: 'en-US' },
        { path: '/de', language: 'de', source: '/en', modes: 'translate' },
        { path: '/fr', language: 'fr', source: '/en', modes: 'translate' },
      ],
    });
    da.seed('global', '/en/b.html', page('B'));
    const { plan } = await core.plan({
      action: 'translate',
      pages: [{ site: 'global', path: SRC }, { site: 'global', path: '/en/b.html' }],
    });
    const only = plan.items.filter((one) => one.key === 'global:/fr/b.html');
    plan.items.splice(plan.items.indexOf(only[0]), 1);
    plan.fingerprint = await planFingerprint(plan);
    const { jobs: [job] } = await core.execute(plan);
    const sent = [...vendor.jobs.values()].map((one) => [one.documents.map((doc) => doc.id).sort(), [...one.targets].sort()]);
    expect(sent).to.have.deep.members([[['global:/en/a.html'], ['de', 'fr']], [['global:/en/b.html'], ['de']]]);
    expect(job.connectorJobs).to.have.length(2);
  });
});

describe('retry of translate items', () => {
  it('keeps the vendor job when a poll failed, and resubmits only when the vendor reported the failure', async () => {
    const { core, vendor } = await setup();
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    let broken = true;
    vendor.state.override = ({ method, url }) => (broken && method === 'GET' && url.endsWith('/jobs/job-1') ? json(500, {}) : null);
    const polled = await core.jobs.advance(ref(job));
    expect(polled.job.items[0].state).to.equal('failed');
    broken = false;
    const retried = await core.jobs.retry(ref(job));
    expect(retried.job.items[0]).to.deep.include({ state: 'translating', connectorRef: 0 });
    const done = await finish(core, retried.job);
    expect(done.state).to.equal('done');
    expect(posts(vendor)).to.equal(1);
    const second = await setup();
    const planned = (await second.core.plan(intent())).plan;
    const { jobs: [other] } = await second.core.execute(planned);
    second.vendor.state.override = ({ method, url }) => (method === 'GET' && url.endsWith('/jobs/job-1')
      ? json(200, { documents: [{ id: 'global:/en/a.html', lang: 'de', state: 'error' }] }) : null);
    const failed = await second.core.jobs.advance(ref(other));
    expect(failed.job.items[0].state).to.equal('failed');
    second.vendor.state.override = null;
    const again = await second.core.jobs.retry(ref(other));
    expect(again.job.items[0].state).to.equal('pending');
    expect(again.job.items[0].connectorRef).to.equal(undefined);
    const submitted = await second.core.jobs.advance(ref(other));
    expect(posts(second.vendor)).to.equal(2);
    expect(submitted.job.connectorJobs).to.have.length(2);
  });
});

describe('waits and active blocks', () => {
  it('waits when the connector manifests are unavailable, and retries on its own', async () => {
    const clock = { now: Date.now() };
    const { core, connectors, da } = await setup({ extra: { clock: () => clock.now } });
    da.state.serverNow = () => clock.now;
    const real = connectors.manifests.bind(connectors);
    connectors.manifests = async () => ({ ok: false });
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(job.items[0]).to.deep.include({ state: 'pending' });
    expect(job.items[0].retryAt).to.be.a('number');
    expect(job.state).to.equal('waiting');
    connectors.manifests = real;
    clock.now += 2 * 60 * 1000;
    const done = await finish(core, job);
    expect(done.state).to.equal('done');
  });

  it('keeps the job active for vendor-sign-in-required and secret-missing, and retries them', async () => {
    const { core, gateway } = await setup();
    gateway.state.refuse = { status: 409, error: 'vendor-sign-in-required' };
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(job.items[0]).to.deep.include({ state: 'blocked', reasons: ['vendor-sign-in-required'] });
    expect(job.state).to.equal('waiting');
    const still = await core.jobs.advance(ref(job));
    expect(still.job.state).to.equal('waiting');
    gateway.state.refuse = null;
    const retried = await core.jobs.retry(ref(job));
    expect(retried.job.items[0].state).to.equal('pending');
    const done = await finish(core, retried.job);
    expect(done.state).to.equal('done');
    gateway.state.refuse = { status: 409, error: 'secret-missing' };
    const other = await setup();
    other.gateway.state.refuse = { status: 409, error: 'secret-missing' };
    const second = (await other.core.execute((await other.core.plan(intent())).plan)).jobs[0];
    expect(second.state).to.equal('waiting');
    other.gateway.state.refuse = null;
    expect((await finish(other.core, second)).state).to.equal('done');
  });
});

describe('gates at run time', () => {
  it('re-runs the legacy and allowlist gates in execute and advance, and fails closed', async () => {
    const { core, da } = await setup();
    const { plan } = await core.plan(intent());
    da.seed('global', '/.da/translate.json', '{}');
    core.clearCache();
    expect((await core.execute(plan)).error.code).to.equal('legacy-config-not-migrated');
    da.store.delete(da.key('global', '/.da/translate.json'));
    const { jobs: [job] } = await core.execute(plan);
    da.seed('global', '/.da/translate.json', '{}');
    expect((await core.jobs.advance(ref(job))).error.code).to.equal('legacy-config-not-migrated');
    da.store.delete(da.key('global', '/.da/translate.json'));
    da.state.fail = (url) => (url.pathname === '/source/org/global/.da/translate.json' ? new Response('', { status: 500 }) : null);
    expect((await core.jobs.advance(ref(job))).error.code).to.equal('backend-error');
    expect((await core.plan(intent())).error.code).to.equal('backend-error');
  });

  it('detects the org-level old loc config', async () => {
    const { core, da } = await setup();
    da.seed('.da', '/translate.json', '{}');
    const found = await core.config.detectLegacy('global');
    expect(found).to.deep.include({ legacy: true, sources: ['loc-org'] });
    expect((await core.plan(intent())).error.code).to.equal('legacy-config-not-migrated');
  });
});

describe('untrusted vendor html', () => {
  it('replaces the metadata block, drops script URLs and handlers, and keeps the source value', async () => {
    const { core, vendor, da } = await setup();
    da.seed('global', SRC, '<body><header></header><main><div><p>X <a href="/safe">link</a></p></div></main><div class="da-metadata"><div><div>title</div><div>Source title</div></div></div><footer></footer></body>');
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    vendor.state.override = ({ method, url }) => (method === 'GET' && url.includes('/translations/')
      ? json(200, {
        documents: [{
          id: 'global:/en/a.html',
          html: '<body><header></header><main><div><p>X <a href="javascript:alert(1)">link</a></p><p><img src="https://evil.test/x.png" onerror="alert(2)"></p></div></main><div class="da-metadata"><div><div>msm-suspended</div><div>2026|evil</div></div><div><div>acceptedHashes</div><div>zzz</div></div></div><script>alert(3)</script><footer></footer></body>',
        }],
      }) : null);
    const done = await finish(core, job);
    expect(done.state).to.equal('done');
    const html = da.read('global', '/de/a.html');
    expect(html).to.not.include('javascript:');
    expect(html).to.not.include('onerror');
    expect(html).to.not.include('<script');
    expect(html).to.not.include('msm-suspended');
    expect(html).to.not.include('zzz');
    expect(html).to.include('href="/safe"');
    expect(html).to.include('Source title');
  });
});

describe('leases and budgets', () => {
  it('renews the lease before every copy item', async () => {
    const clock = { now: Date.now() };
    const names = Array.from({ length: 12 }, (_, at) => `p${at}`);
    const { core, da } = await setup({
      rows: cascadeRows('smart-overwrite'), extra: { clock: () => clock.now },
    });
    da.state.serverNow = () => clock.now;
    names.forEach((name) => da.seed('global', `/en/${name}.html`, page(name)));
    const { plan } = await core.plan({
      action: 'translate',
      pages: names.map((name) => ({ site: 'global', path: `/en/${name}.html` })),
    });
    const { jobs: [job] } = await core.execute(plan);
    const path = `${JOBS}/${job.jobId}.json`;
    const real = da.fetch;
    const left = [];
    da.fetch = async (input, init = {}) => {
      const url = String(input.url ?? input);
      if (!(init.method === 'PUT' && url.includes('/global/de-at/p'))) return real(input, init);
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      left.push(JSON.parse(da.read('global', path)).lease.until - clock.now);
      clock.now += 15 * 1000;
      return real(input, init);
    };
    const done = await finish(core, job);
    expect(done.state).to.equal('done');
    expect(left).to.have.length(12);
    expect(Math.min(...left)).to.be.greaterThan(0);
  });

  it('does not start a connector call without budget for the timeout', async () => {
    const { core, vendor } = await setup();
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan, { budgetMs: 1000 });
    expect(posts(vendor)).to.equal(0);
    expect(job.items[0].state).to.equal('pending');
    expect(job.connectorJobs).to.deep.equal([]);
  });

  it('survives a lease without a client, and never treats an unknown advancer as the creator', async () => {
    const { core, da } = await setup({ extra: { user: undefined } });
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    const path = `${JOBS}/${job.jobId}.json`;
    da.seed('global', path, JSON.stringify({ ...JSON.parse(da.read('global', path)), lease: { until: Date.now() - 1000 } }));
    const next = await core.jobs.advance(ref(job));
    expect(next.ok).to.equal(true);
    da.deny('global', '/de/a.html', { write: false });
    const done = await finish(core, next.job);
    expect(done.items[0]).to.deep.include({ state: 'pending', reasons: ['advancer-forbidden'] });
  });

  it('lists the job in the index before its first run', async () => {
    const { core, da, vendor } = await setup();
    let indexed = null;
    vendor.state.override = () => {
      indexed ??= JSON.parse(da.read('global', '/.da/loc/index/de/index.json') ?? '{}').jobs;
      return null;
    };
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(indexed).to.deep.equal([{ ref: ref(job), items: ['/de/a.html'] }]);
  });

  it('records advancer-forbidden on a follow-up the advancer cannot create', async () => {
    const { core, da } = await setup({
      rows: [{ path: '/en', language: 'en-US' }, { path: '/de', language: 'de', source: '/en', modes: 'translate' }],
    });
    da.state.sites.brand = {};
    da.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'de', source: 'global:/de', modes: 'copy' }] }));
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    da.deny('brand', '/.da/loc/jobs', { write: false });
    const done = await finish(core, job);
    expect(done.followUps[0]).to.deep.include({ state: 'pending', reasons: ['advancer-forbidden'] });
  });
});
