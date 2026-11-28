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
const json = (status, body, headers = {}) => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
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
