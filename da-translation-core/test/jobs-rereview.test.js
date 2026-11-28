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
import { setup, SRC, DE } from './jobs-helpers.js';

const intent = (extra = {}) => ({ action: 'translate', pages: [{ site: 'global', path: SRC }], ...extra });
const ref = (job) => ({ site: job.site, jobId: job.jobId });
const finish = async (core, job, rounds = 8) => {
  let current = job;
  for (let i = 0; i < rounds && ['running', 'paused', 'waiting'].includes(current.state); i += 1) {
    current = (await core.jobs.advance(ref(current))).job;
  }
  return current;
};

describe('translated results over an edited target', () => {
  it('lets the conflict behavior handle a target edited during translation', async () => {
    const { core, da } = await setup();
    const first = (await core.execute((await core.plan(intent())).plan)).jobs[0];
    await finish(core, first);
    da.seed('global', SRC, page(['Welcome to Acme', 'Changed paragraph']));
    core.clearCache();
    const { plan } = await core.plan(intent());
    expect(plan.items[0]).to.deep.include({ expect: 'update', conflictBehavior: 'smart-overwrite' });
    const { jobs: [job] } = await core.execute(plan);
    da.seed('global', DE, da.read('global', DE).replace('WELCOME TO', 'LOCAL EDIT'));
    core.clearCache();
    const done = await finish(core, job);
    expect(['done', 'needs-review']).to.include(done.items[0].state);
    expect(da.read('global', DE)).to.include('LOCAL EDIT');
    expect(da.read('global', DE)).to.include('CHANGED PARAGRAPH');
  });
});

const AT = '/de-at/a.html';
const AT_KEY = `global:${AT}`;
const cascadeRows = (behaviors = 'smart-overwrite') => [
  { path: '/en', language: 'en-US' },
  { path: '/de', language: 'de', source: '/en', modes: 'translate' },
  { path: '/de-at', language: 'de-AT', source: '/de', modes: 'copy', conflictBehaviors: behaviors },
];
const item = (job, key) => job.items.find((one) => one.key === key);

async function staleCopyChild(behaviors) {
  const ctx = await setup({ rows: cascadeRows(behaviors) });
  const { core, da } = ctx;
  const { jobs: [first] } = await core.execute((await core.plan(intent())).plan, { confirm: true });
  await finish(core, first);
  core.clearCache();
  da.seed('global', DE, da.read('global', DE).replace('WELCOME', 'HELLO'));
  core.clearCache();
  const { plan } = await core.plan(intent());
  expect(item(plan, AT_KEY).expect).to.equal('update');
  da.seed('global', AT, da.read('global', AT).replace('SECOND', 'AUSTRIAN EDIT'));
  const { jobs: [job] } = await core.execute(plan, { confirm: true });
  const done = await finish(core, job);
  expect(item(done, AT_KEY).state).to.equal('stale-plan');
  return { ...ctx, done };
}

describe('retry of a stale-plan item', () => {
  it('re-plans it from the live page and then applies it', async () => {
    const { core, da, done } = await staleCopyChild();
    const retried = await core.jobs.retry(ref(done));
    expect(item(retried.job, AT_KEY).expect).to.equal('conflicts-likely');
    const again = await finish(core, retried.job);
    expect(['done', 'needs-review']).to.include(item(again, AT_KEY).state);
    expect(da.read('global', AT)).to.include('AUSTRIAN EDIT');
  });

  it('still asks for confirmation when the re-planned item is destructive', async () => {
    const { core, da, done } = await staleCopyChild('overwrite');
    const retried = await core.jobs.retry(ref(done));
    expect(item(retried.job, AT_KEY)).to.deep.include({ expect: 'conflicts-likely', destructive: true });
    const again = await finish(core, retried.job);
    expect(item(again, AT_KEY)).to.deep.include({ state: 'pending', reasons: ['needs-confirmation'] });
    expect(da.read('global', AT)).to.include('AUSTRIAN EDIT');
  });
});

describe('job-in-flight child of a pending parent', () => {
  it('re-plans without ending skipped while its parent is open', async () => {
    const { core, da } = await setup({ rows: cascadeRows() });
    const indexFile = '/.da/loc/index/de-at/index.json';
    da.seed('global', indexFile, JSON.stringify({
      version: 1, jobs: [{ ref: { site: 'global', jobId: 'other' }, items: [AT] }], pending: {}, status: {},
    }));
    core.clearCache();
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(item(job, AT_KEY)).to.deep.include({ state: 'blocked', reasons: ['job-in-flight'] });
    const index = JSON.parse(da.read('global', indexFile));
    index.jobs = index.jobs.filter((entry) => entry.ref.jobId !== 'other');
    da.seed('global', indexFile, JSON.stringify(index));
    core.clearCache();
    const done = await finish(core, job);
    expect(item(done, AT_KEY).state).to.equal('done');
    expect(da.read('global', AT)).to.include('WELCOME');
  });
});

const json = (status, body, headers = {}) => ({
  status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const posts = (vendor) => vendor.state.calls.filter((call) => call === 'POST /jobs').length;

describe('retry of one failed document', () => {
  it('resubmits a document the vendor failed while another of the same language is in progress', async () => {
    const { core, vendor, da } = await setup();
    da.seed('global', '/en/b.html', page('Bee'));
    const { plan } = await core.plan({
      action: 'translate',
      pages: [{ site: 'global', path: SRC }, { site: 'global', path: '/en/b.html' }],
    });
    const { jobs: [job] } = await core.execute(plan);
    vendor.state.override = ({ method, url }) => (method === 'GET' && url.endsWith('/jobs/job-1') ? json(200, {
      documents: [
        { id: 'global:/en/a.html', lang: 'de', state: 'error' },
        { id: 'global:/en/b.html', lang: 'de', state: 'translating' },
      ],
    }) : null);
    const polled = await core.jobs.advance(ref(job));
    expect(item(polled.job, 'global:/de/a.html').state).to.equal('failed');
    const retried = await core.jobs.retry(ref(job), { items: ['global:/de/a.html'] });
    expect(item(retried.job, 'global:/de/a.html').state).to.equal('pending');
    expect(item(retried.job, 'global:/de/a.html').connectorRef).to.equal(undefined);
    expect(item(retried.job, 'global:/de/b.html')).to.deep.include({ state: 'translating', connectorRef: 0 });
    await core.jobs.advance(ref(job));
    expect(posts(vendor)).to.equal(2);
  });
});

describe('reconcile errors', () => {
  it('keeps the submission pending after a transient reconcile error', async () => {
    const { core, vendor } = await setup();
    let first = true;
    vendor.state.override = ({ method, url }) => {
      if (method === 'POST' && url.endsWith('/jobs') && first) {
        first = false;
        return json(500, {});
      }
      if (method === 'GET' && url.includes('/jobs?name=')) return json(429, {}, { 'retry-after': '5' });
      return null;
    };
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    const next = await core.jobs.advance(ref(job));
    expect(next.job.connectorJobs.map((entry) => entry.submit)).to.deep.equal(['pending']);
    expect(next.job.items[0].reasons).to.not.include('submission-uncertain');
    vendor.state.override = ({ method, url }) => (method === 'GET' && url.includes('/jobs?name=') ? json(500, {}) : null);
    const again = await core.jobs.advance(ref(job));
    expect(again.job.connectorJobs.map((entry) => entry.submit)).to.deep.equal(['pending']);
  });
});

describe('follow-up the advancer cannot create', () => {
  it('saves the reason without counting as progress', async () => {
    const { core, da } = await setup({
      rows: [{ path: '/en', language: 'en-US' }, { path: '/de', language: 'de', source: '/en', modes: 'translate' }],
    });
    da.state.sites.brand = {};
    da.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'de', source: 'global:/de', modes: 'copy' }] }));
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    da.deny('brand', '/.da/loc/jobs', { write: false });
    const done = await finish(core, job);
    const path = `/.da/loc/jobs/${job.jobId}.json`;
    const puts = () => da.requests.filter((entry) => entry.method === 'PUT' && entry.url.includes(path)).length;
    const before = puts();
    const again = await core.jobs.advance(ref(done));
    expect(puts() - before).to.equal(2);
    expect(again.job.followUps[0]).to.deep.include({ state: 'pending', reasons: ['advancer-forbidden'] });
  });
});

describe('submit attempts', () => {
  it('fails an item after three submit attempts, and retry starts over', async () => {
    const clock = { now: Date.now() };
    const { core, vendor, da } = await setup({ extra: { clock: () => clock.now } });
    da.state.serverNow = () => clock.now;
    let attempts = 0;
    vendor.state.override = ({ method, url }) => {
      if (!(method === 'POST' && url.endsWith('/jobs'))) return null;
      attempts += 1;
      return json(500, {});
    };
    const { plan } = await core.plan(intent());
    let { jobs: [job] } = await core.execute(plan);
    for (let i = 0; i < 6; i += 1) {
      clock.now += 6 * 60 * 1000;
      job = (await core.jobs.advance(ref(job))).job;
    }
    expect(attempts).to.equal(3);
    expect(job.items[0]).to.deep.include({ state: 'failed', reasons: ['vendor-error'] });
    expect(job.state).to.equal('done-with-issues');
    vendor.state.override = null;
    const retried = await core.jobs.retry(ref(job));
    const done = await finish(core, retried.job);
    expect(done.state).to.equal('done');
  });

  it('does not count rate-limited submits as attempts', async () => {
    const clock = { now: Date.now() };
    const { core, vendor, da } = await setup({ extra: { clock: () => clock.now } });
    da.state.serverNow = () => clock.now;
    vendor.state.override = ({ method, url }) => (method === 'POST' && url.endsWith('/jobs') ? json(429, {}) : null);
    const { plan } = await core.plan(intent());
    let { jobs: [job] } = await core.execute(plan);
    for (let i = 0; i < 5; i += 1) {
      clock.now += 6 * 60 * 1000;
      job = (await core.jobs.advance(ref(job))).job;
    }
    expect(job.items[0].state).to.equal('pending');
    vendor.state.override = null;
    clock.now += 6 * 60 * 1000;
    expect((await finish(core, job)).state).to.equal('done');
  });

  it('adds no connector entry per advance while the vendor sign-in is missing', async () => {
    const { core, gateway } = await setup();
    gateway.state.refuse = { status: 409, error: 'vendor-sign-in-required' };
    const { plan } = await core.plan(intent());
    let { jobs: [job] } = await core.execute(plan);
    for (let i = 0; i < 5; i += 1) job = (await core.jobs.advance(ref(job))).job;
    expect(job.connectorJobs).to.deep.equal([]);
    expect(job.items[0]).to.deep.include({ state: 'blocked', reasons: ['vendor-sign-in-required'] });
    gateway.state.refuse = null;
    const done = await finish(core, job);
    expect(done.state).to.equal('done');
    expect(done.connectorJobs).to.have.length(1);
  });
});

const NAMES = Array.from({ length: 12 }, (_, at) => `p${String(at).padStart(2, '0')}`);

async function manyPages(rows) {
  const clock = { now: Date.now() };
  const ctx = await setup({ rows, extra: { clock: () => clock.now } });
  ctx.da.state.serverNow = () => clock.now;
  NAMES.forEach((name) => ctx.da.seed('global', `/en/${name}.html`, page(name)));
  const { plan } = await ctx.core.plan({
    action: 'translate',
    pages: NAMES.map((name) => ({ site: 'global', path: `/en/${name}.html` })),
  });
  const { jobs: [job] } = await ctx.core.execute(plan);
  return { ...ctx, job, clock };
}

describe('applying fetched results', () => {
  it('applies at most four at a time and renews the lease as it goes', async () => {
    const {
      core, da, job, clock,
    } = await manyPages();
    const path = `/.da/loc/jobs/${job.jobId}.json`;
    const real = da.fetch;
    const left = [];
    let active = 0;
    let peak = 0;
    da.fetch = async (input, init = {}) => {
      const url = String(input.url ?? input);
      if (!(init.method === 'PUT' && url.includes('/global/de/p'))) return real(input, init);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      left.push(JSON.parse(da.read('global', path)).lease.until - clock.now);
      clock.now += 15 * 1000;
      active -= 1;
      return real(input, init);
    };
    const done = await finish(core, job);
    expect(done.state).to.equal('done');
    expect(left).to.have.length(12);
    expect(peak).to.equal(4);
    expect(Math.min(...left)).to.be.greaterThan(0);
  });

  it('holds a vendor retryAfter to at most one hour', async () => {
    const clock = { now: Date.now() };
    const { core, vendor, da } = await setup({ extra: { clock: () => clock.now } });
    da.state.serverNow = () => clock.now;
    vendor.state.override = ({ method, url }) => (method === 'POST' && url.endsWith('/jobs')
      ? json(429, {}, { 'retry-after': '86400' }) : null);
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(job.items[0].retryAt - clock.now).to.be.within(3590 * 1000, 3600 * 1000);
  });
});

async function dieAt(ctx, job, target, { landed }) {
  const { core, da } = ctx;
  const path = `/.da/loc/jobs/${job.jobId}.json`;
  const real = da.fetch;
  let record = null;
  da.fetch = async (input, init = {}) => {
    const url = String(input.url ?? input);
    if (!(init.method === 'PUT' && url.endsWith(`/global${target}`))) return real(input, init);
    record ??= JSON.parse(da.read('global', path));
    return landed ? real(input, init) : new Response('', { status: 500 });
  };
  await finish(core, job);
  da.fetch = real;
  expect(record, `no write of ${target}`).to.not.equal(null);
  const dead = record.items.find((one) => one.key === `global:${target}`);
  dead.state = 'running';
  record.state = 'running';
  record.lease = { by: { client: 'dead' }, until: Date.now() - 1000 };
  da.seed('global', path, JSON.stringify(record));
  core.clearCache();
}

const writes = (da, target) => da.requests
  .filter((entry) => entry.method === 'PUT' && entry.url.endsWith(`/global${target}`)).length;

async function secondRun(behaviors) {
  const ctx = await setup({ rows: cascadeRows(behaviors) });
  const { core, da } = ctx;
  const { jobs: [first] } = await core.execute((await core.plan(intent())).plan, { confirm: true });
  await finish(core, first);
  da.seed('global', SRC, page(['Welcome to Acme', 'Changed paragraph']));
  core.clearCache();
  const { plan } = await core.plan(intent());
  const { jobs: [job] } = await core.execute(plan, { confirm: true });
  return { ...ctx, job };
}

describe('items left running by a dead client', () => {
  it('picks up a translate item and a copy item whose writes never landed', async () => {
    const translate = await setup();
    const { jobs: [job] } = await translate.core.execute((await translate.core.plan(intent())).plan);
    await dieAt(translate, job, DE, { landed: false });
    const done = await finish(translate.core, job);
    expect(done.items[0].state).to.equal('done');
    expect(translate.da.read('global', DE)).to.include('WELCOME');
    const copy = await secondRun();
    await dieAt(copy, copy.job, AT, { landed: false });
    const copied = await finish(copy.core, copy.job);
    expect(item(copied, AT_KEY).state).to.equal('done');
    expect(copy.da.read('global', AT)).to.include('CHANGED');
  });

  it('does not report stale-plan for a translated create that already landed', async () => {
    const ctx = await setup();
    const { jobs: [job] } = await ctx.core.execute((await ctx.core.plan(intent())).plan);
    await dieAt(ctx, job, DE, { landed: true });
    const before = writes(ctx.da, DE);
    const done = await finish(ctx.core, job);
    expect(done.items[0].state).to.equal('done');
    expect(done.state).to.equal('done');
    expect(writes(ctx.da, DE)).to.equal(before);
  });

  it('does not report stale-plan for a merge copy that already landed with open review', async () => {
    const ctx = await secondRun('merge');
    await dieAt(ctx, ctx.job, AT, { landed: true });
    const before = writes(ctx.da, AT);
    const done = await finish(ctx.core, ctx.job);
    expect(item(done, AT_KEY).state).to.equal('needs-review');
    expect(writes(ctx.da, AT)).to.equal(before);
  });

  it('does not overwrite again after a destructive copy landed and the page was edited', async () => {
    const ctx = await secondRun('overwrite');
    await dieAt(ctx, ctx.job, AT, { landed: true });
    ctx.da.seed('global', AT, ctx.da.read('global', AT).replace('CHANGED', 'EDITED AFTERWARDS'));
    ctx.core.clearCache();
    const before = writes(ctx.da, AT);
    const done = await finish(ctx.core, ctx.job);
    expect(item(done, AT_KEY)).to.deep.include({ state: 'pending', reasons: ['needs-confirmation'] });
    expect(writes(ctx.da, AT)).to.equal(before);
    expect(ctx.da.read('global', AT)).to.include('EDITED AFTERWARDS');
  });

  it('marks an untouched overwrite copy that already landed as done without a write', async () => {
    const ctx = await secondRun('overwrite');
    await dieAt(ctx, ctx.job, AT, { landed: true });
    const before = writes(ctx.da, AT);
    const done = await finish(ctx.core, ctx.job);
    expect(item(done, AT_KEY).state).to.equal('done');
    expect(writes(ctx.da, AT)).to.equal(before);
  });

  it('does not report skipped for a create-only copy that already landed', async () => {
    const ctx = await setup({ rows: cascadeRows('create-only') });
    const { jobs: [job] } = await ctx.core.execute((await ctx.core.plan(intent())).plan);
    await dieAt(ctx, job, AT, { landed: true });
    const done = await finish(ctx.core, job);
    expect(item(done, AT_KEY).state).to.equal('done');
  });
});

async function submitted(pages = [SRC]) {
  const ctx = await setup();
  pages.filter((one) => one !== SRC).forEach((one) => ctx.da.seed('global', one, page('Bee')));
  const { plan } = await ctx.core.plan({
    action: 'translate', pages: pages.map((path) => ({ site: 'global', path })),
  });
  const { jobs: [job] } = await ctx.core.execute(plan);
  const path = `/.da/loc/jobs/${job.jobId}.json`;
  const rewrite = (change) => {
    const record = JSON.parse(ctx.da.read('global', path));
    change(record);
    record.state = 'paused';
    ctx.da.seed('global', path, JSON.stringify(record));
  };
  return { ...ctx, job, rewrite };
}

const unsaved = (record) => {
  record.connectorJobs[0].submit = 'pending';
  record.connectorJobs[0].pendingAt = Date.now();
  record.connectorJobs[0].state = null;
};

describe('retry of an unresolved vendor entry', () => {
  it('reconciles a pending entry instead of submitting again', async () => {
    const {
      core, vendor, job, rewrite,
    } = await submitted([SRC, '/en/b.html']);
    rewrite((record) => {
      unsaved(record);
      Object.assign(record.items[0], { state: 'blocked', reasons: ['config-changed'] });
      Object.assign(record.items[1], { state: 'failed', reasons: ['not-found'] });
    });
    const retried = await core.jobs.retry(ref(job));
    expect(retried.job.items.map((one) => [one.state, one.connectorRef]))
      .to.deep.equal([['pending', 0], ['pending', 0]]);
    const next = await core.jobs.advance(ref(job));
    expect(next.job.connectorJobs.map((entry) => entry.submit)).to.deep.equal(['submitted']);
    expect(posts(vendor)).to.equal(1);
  });

  it('leaves items that are not open alone when reconcile finds the vendor job', async () => {
    const { core, job, rewrite } = await submitted([SRC, '/en/b.html']);
    rewrite((record) => {
      unsaved(record);
      record.items[0].state = 'pending';
      Object.assign(record.items[1], { state: 'failed', reasons: ['backend-error'] });
    });
    const next = await core.jobs.advance(ref(job));
    expect(next.job.items[1]).to.deep.include({ state: 'failed', reasons: ['backend-error'] });
  });

  it('keeps an uncertain entry uncertain', async () => {
    const {
      core, vendor, job, rewrite,
    } = await submitted();
    rewrite((record) => {
      record.connectorJobs[0].submit = 'uncertain';
      Object.assign(record.items[0], { state: 'blocked', reasons: ['config-changed'] });
    });
    const retried = await core.jobs.retry(ref(job));
    expect(retried.job.items[0]).to.deep.include({
      state: 'translating', reasons: ['submission-uncertain'], connectorRef: 0,
    });
    await core.jobs.advance(ref(job));
    expect(posts(vendor)).to.equal(1);
  });
});

describe('permanent reconcile errors', () => {
  it('fails the items with the reason, and a retry reconciles again', async () => {
    const {
      core, vendor, job, rewrite,
    } = await submitted();
    rewrite((record) => {
      unsaved(record);
      record.items[0].state = 'pending';
    });
    vendor.state.override = ({ url }) => (url.includes('/jobs?name=') ? json(401, {}) : null);
    const next = await core.jobs.advance(ref(job));
    expect(next.job.items[0]).to.deep.include({ state: 'failed', reasons: ['auth-failed'] });
    expect(next.job.connectorJobs[0].submit).to.equal('pending');
    expect(next.job.state).to.equal('done-with-issues');
    vendor.state.override = null;
    const retried = await core.jobs.retry(ref(job));
    const done = await finish(core, retried.job);
    expect(done.state).to.equal('done');
    expect(posts(vendor)).to.equal(1);
  });

  it('blocks the items on a missing secret and recovers once it is set', async () => {
    const {
      core, vendor, gateway, job, rewrite,
    } = await submitted();
    rewrite((record) => {
      unsaved(record);
      record.items[0].state = 'pending';
    });
    gateway.state.refuse = { status: 409, error: 'secret-missing' };
    const next = await core.jobs.advance(ref(job));
    expect(next.job.items[0]).to.deep.include({ state: 'blocked', reasons: ['secret-missing'] });
    expect(next.job.state).to.equal('waiting');
    gateway.state.refuse = null;
    const done = await finish(core, next.job);
    expect(done.state).to.equal('done');
    expect(posts(vendor)).to.equal(1);
  });
});

async function editedAfterPlan({ editedBeforePlan }) {
  const ctx = await setup({ rows: cascadeRows('overwrite') });
  const { core, da } = ctx;
  const { jobs: [first] } = await core.execute((await core.plan(intent())).plan, { confirm: true });
  await finish(core, first);
  if (editedBeforePlan) {
    da.seed('global', AT, da.read('global', AT).replace('SECOND PARAGRAPH', 'LOCAL ONE'));
  }
  da.seed('global', SRC, page(['Welcome to Acme', 'SECOND paragraph']));
  core.clearCache();
  const { plan } = await core.plan(intent());
  const { jobs: [job] } = await core.execute(plan, { confirm: true });
  const from = editedBeforePlan ? 'LOCAL ONE' : 'SECOND PARAGRAPH';
  da.seed('global', AT, da.read('global', AT).replace(from, 'LOCAL TWO'));
  core.clearCache();
  const before = writes(da, AT);
  const done = await finish(core, job);
  return {
    ...ctx, plan, job: done, before,
  };
}

describe('overwrite of a target edited after the plan', () => {
  it('waits for a new confirmation, and overwrites once it has one', async () => {
    const {
      core, da, plan, job, before,
    } = await editedAfterPlan({ editedBeforePlan: true });
    expect(item(plan, AT_KEY).destructive).to.equal(true);
    expect(item(job, AT_KEY)).to.deep.include({ state: 'pending', reasons: ['needs-confirmation'] });
    expect(writes(da, AT)).to.equal(before);
    const { default: helix5 } = await import('../src/backend/helix5.js');
    const { etag } = await helix5({ org: 'org', fetch: da.fetch }).source.get({ site: 'global', path: AT });
    const confirmed = await core.jobs.advance(ref(job), {
      confirmDestructive: [{ key: AT_KEY, targetEtag: etag }],
    });
    expect(item(confirmed.job, AT_KEY).state).to.equal('done');
    expect(da.read('global', AT)).to.not.include('LOCAL TWO');
  });

  it('treats the write as destructive even when the page looks up to date with its source', async () => {
    const { da, job, before } = await editedAfterPlan({ editedBeforePlan: false });
    expect(item(job, AT_KEY)).to.deep.include({
      state: 'pending', reasons: ['needs-confirmation'], destructive: true,
    });
    expect(writes(da, AT)).to.equal(before);
    expect(da.read('global', AT)).to.include('LOCAL TWO');
  });
});

describe('retry of config and gateway blocks', () => {
  const reasons = [
    'connector-disabled', 'connector-not-allowed', 'secret-invalid', 'scope-invalid',
    'translation-config-unreadable', 'translation-config-invalid',
  ];

  reasons.forEach((reason) => {
    it(`retries an item blocked with ${reason}, reconciling first`, async () => {
      const {
        core, vendor, job, rewrite,
      } = await submitted();
      rewrite((record) => {
        unsaved(record);
        Object.assign(record.items[0], { state: 'blocked', reasons: [reason] });
      });
      const retried = await core.jobs.retry(ref(job));
      expect(retried.job.items[0]).to.deep.include({ state: 'pending', connectorRef: 0 });
      const next = await core.jobs.advance(ref(job));
      expect(next.job.connectorJobs[0].submit).to.equal('submitted');
      expect(posts(vendor)).to.equal(1);
    });
  });
});

const suspendedSource = () => addMeta(page(['Welcome to Acme', 'Second paragraph']), {
  'msm-suspended': '2026-11-20T10:00:00Z|jane', title: 'Kept title',
});

describe('source suspension metadata', () => {
  it('is not carried into a translated or copied target', async () => {
    const ctx = await setup({ rows: cascadeRows() });
    const { core, da } = ctx;
    da.seed('global', SRC, suspendedSource());
    const { jobs: [job] } = await core.execute((await core.plan(intent())).plan);
    const done = await finish(core, job);
    expect(done.state).to.equal('done');
    [DE, AT].forEach((path) => {
      expect(da.read('global', path)).to.include('Kept title');
      expect(da.read('global', path)).to.not.include('msm-suspended');
    });
  });

  ['smart-overwrite', 'merge', 'overwrite', 'create-only'].forEach((behavior) => {
    it(`is not carried by a ${behavior} copy of a suspended parent page`, async () => {
      const ctx = await setup({ rows: cascadeRows(behavior) });
      const { core, da } = ctx;
      const { jobs: [first] } = await core.execute((await core.plan(intent())).plan, { confirm: true });
      await finish(core, first);
      if (behavior === 'create-only') da.store.delete(da.key('global', AT));
      da.seed('global', SRC, page(['Welcome to Acme', 'Changed paragraph']));
      core.clearCache();
      const { plan } = await core.plan(intent());
      const real = da.fetch;
      let parentWritten = false;
      let marked = false;
      da.fetch = async (input, init = {}) => {
        const url = String(input.url ?? input);
        const method = init.method ?? 'GET';
        if (method === 'PUT' && url.endsWith(`/global${DE}`)) parentWritten = true;
        if (parentWritten && !marked && method === 'GET' && url.endsWith(`/global${AT}`)) {
          marked = true;
          da.seed('global', DE, addMeta(da.read('global', DE), {
            'MSM-Suspended': '2026-11-20T10:00:00Z|jane',
          }));
        }
        return real(input, init);
      };
      const { jobs: [job] } = await core.execute(plan, { confirm: true });
      const done = await finish(core, job);
      expect(marked).to.equal(true);
      expect(['done', 'needs-review']).to.include(item(done, AT_KEY).state);
      expect(da.read('global', AT).toLowerCase()).to.not.include('msm-suspended');
    });
  });
});
