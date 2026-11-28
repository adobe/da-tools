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
  expect, page, sheet, LOC,
} from './helpers.js';
import {
  setup, SRC, JOBS,
} from './jobs-helpers.js';

const intent = (extra = {}) => ({ action: 'translate', pages: [{ site: 'global', path: SRC }], ...extra });
const ref = (job) => ({ site: job.site, jobId: job.jobId });
const started = async (core, extra) => {
  const { plan } = await core.plan(intent(extra));
  const result = await core.execute(plan);
  return result.jobs[0];
};
const json = (status, body, headers = {}) => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('execute', () => {
  it('refuses a plan that was edited, and a plan whose config changed', async () => {
    const { core, da } = await setup();
    const { plan } = await core.plan(intent());
    expect((await core.execute({ ...plan, items: plan.items.map((item) => ({ ...item, op: 'copy' })) })).error.code).to.equal('stale-plan');
    da.seed('global', LOC, sheet({
      locations: [{ path: '/en', language: 'en-US' }, { path: '/de', language: 'de', source: '/en', modes: 'translate', label: 'Deutsch' }],
    }));
    core.clearCache();
    expect((await core.execute(plan)).error.code).to.equal('stale-plan');
  });

  it('writes the record with If-None-Match and reports sites it could not start', async () => {
    const { core, da } = await setup();
    const { plan } = await core.plan(intent());
    da.state.fail = (url, init) => (init.method === 'PUT' && url.pathname.includes('/.da/loc/jobs/') ? new Response('', { status: 500 }) : null);
    const failed = await core.execute(plan);
    expect(failed).to.deep.include({ ok: true, jobs: [], notStarted: ['global'] });
    da.state.fail = null;
    const result = await core.execute(plan);
    expect(result.notStarted).to.deep.equal([]);
    const put = da.requests.find((entry) => entry.method === 'PUT' && entry.url.includes('/.da/loc/jobs/'));
    expect(put.headers['if-none-match']).to.equal('*');
  });

  it('records a record per item state: skipped, forbidden and blocked items are never run', async () => {
    const { core, da } = await setup();
    da.seed('global', '/en/b.html', page('B'));
    da.deny('global', '/de/b.html', { write: false });
    const { plan } = await core.plan({ action: 'translate', pages: [{ site: 'global', path: SRC }, { site: 'global', path: '/en/b.html' }, { site: 'global', path: '/en/none.html' }] });
    const { jobs: [job] } = await core.execute(plan);
    const states = Object.fromEntries(job.items.map((item) => [item.key, item.state]));
    expect(states).to.deep.equal({
      'global:/de/a.html': 'translating', 'global:/de/b.html': 'translating', 'global:/de/none.html': 'skipped',
    });
  });
});

describe('advance', () => {
  it('is read-only while another client holds a live lease, and takes over an expired or forged one', async () => {
    const { core, da } = await setup();
    const job = await started(core);
    const path = `${JOBS}/${job.jobId}.json`;
    const record = JSON.parse(da.read('global', path));
    const base = Date.now();
    da.seed('global', path, JSON.stringify({ ...record, state: 'running', lease: { by: { client: 'other', user: 'bob' }, until: base + 60000 } }));
    const blocked = await core.jobs.advance(ref(job));
    expect(blocked).to.include({ ok: true, leased: true });
    expect(blocked.job.lease.by.client).to.equal('other');
    da.seed('global', path, JSON.stringify({ ...record, state: 'running', lease: { by: { client: 'other', user: 'bob' }, until: base + 60 * 60 * 1000 } }));
    expect((await core.jobs.advance(ref(job))).leased).to.equal(undefined);
    da.seed('global', path, JSON.stringify({ ...record, state: 'running', lease: { by: { client: 'other', user: 'bob' }, until: base - 1000 } }));
    const taken = await core.jobs.advance(ref(job));
    expect(taken.leased).to.equal(undefined);
    expect(taken.job.lease).to.equal(null);
  });

  it('gives the lease away when another client writes the record meanwhile', async () => {
    const { core, da, vendor } = await setup();
    const job = await started(core);
    const path = `${JOBS}/${job.jobId}.json`;
    vendor.state.override = ({ method, url }) => {
      if (method === 'GET' && url.endsWith('/jobs/job-1')) {
        da.seed('global', path, JSON.stringify({ ...JSON.parse(da.read('global', path)), title: 'Edited elsewhere' }));
      }
      return null;
    };
    const result = await core.jobs.advance(ref(job));
    expect(result).to.include({ ok: true, leased: true });
    expect(result.job.title).to.equal('Edited elsewhere');
  });

  it('renews the lease before a connector call when little is left', async () => {
    const clock = { now: Date.now() };
    const { core, da, vendor } = await setup({ extra: { clock: () => clock.now } });
    const job = await started(core);
    const path = `${JOBS}/${job.jobId}.json`;
    vendor.state.readyAfter = 1;
    vendor.state.override = ({ method, url }) => {
      if (method === 'GET' && url.endsWith('/jobs/job-1')) clock.now += 90 * 1000;
      return null;
    };
    const writes = () => da.requests.filter((entry) => entry.method === 'PUT' && entry.url.includes(path)).length;
    const before = writes();
    const result = await core.jobs.advance(ref(job));
    expect(result.job.state).to.equal('done');
    expect(writes() - before).to.be.greaterThan(3);
    expect(result.job.lease).to.equal(null);
  });

  it('refuses without write access to .da/loc/', async () => {
    const { core, da } = await setup();
    const job = await started(core);
    da.deny('global', '/.da/loc/jobs', { write: false });
    expect((await core.jobs.advance(ref(job))).error.code).to.equal('no-loc-write');
  });

  it('stops between items when the budget runs out', async () => {
    const clock = { now: Date.now() };
    const { core, vendor } = await setup({ extra: { clock: () => clock.now } });
    const job = await started(core);
    vendor.state.readyAfter = 1;
    const result = await core.jobs.advance(ref(job), { budgetMs: -1 });
    expect(result.job.state).to.equal('waiting');
    expect(result.job.items[0].state).to.equal('translating');
  });
});

describe('translate failures', () => {
  it('fails the items when the vendor rejects the credentials', async () => {
    const { core, vendor } = await setup();
    vendor.state.override = ({ method, url }) => (method === 'POST' && url.endsWith('/jobs') ? json(401, {}) : null);
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(job.state).to.equal('done-with-issues');
    expect(job.items[0]).to.deep.include({ state: 'failed', reasons: ['auth-failed'] });
    expect(job.connectorJobs[0].submit).to.equal('abandoned');
    expect(job.items[0].connectorRef).to.equal(undefined);
  });

  it('holds items back on a rate limit and submits once, then again after the retry time', async () => {
    const clock = { now: Date.now() };
    const { core, vendor, da } = await setup({ extra: { clock: () => clock.now } });
    da.state.serverNow = () => clock.now;
    let limited = true;
    let posts = 0;
    vendor.state.override = ({ method, url }) => {
      if (!(method === 'POST' && url.endsWith('/jobs'))) return null;
      posts += 1;
      return limited ? json(429, {}, { 'retry-after': '5' }) : null;
    };
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(posts).to.equal(1);
    expect(job.connectorJobs).to.deep.equal([]);
    expect(job.items[0].state).to.equal('pending');
    expect(job.items[0].retryAt).to.be.a('number');
    expect(job.items[0].connectorRef).to.equal(undefined);
    expect(job.state).to.equal('waiting');
    const early = await core.jobs.advance(ref(job));
    expect(posts).to.equal(1);
    expect(early.job.items[0].state).to.equal('pending');
    limited = false;
    clock.now += 10 * 1000;
    const next = await core.jobs.advance(ref(job));
    expect(posts).to.equal(2);
    expect(next.job.items[0].state).to.equal('translating');
    expect(next.job.items[0].retryAt).to.equal(undefined);
    expect(next.job.connectorJobs).to.have.length(1);
  });

  it('maps gateway refusals to item states', async () => {
    const cases = [
      [409, 'secret-missing', 'blocked', 'secret-missing'],
      [403, 'forbidden-target', 'forbidden', 'forbidden-target'],
      [403, 'egress-denied', 'failed', 'egress-denied'],
      [409, 'vendor-sign-in-required', 'blocked', 'vendor-sign-in-required'],
    ];
    await Promise.all(cases.map(async ([status, error, state, reason]) => {
      const { core, gateway } = await setup();
      gateway.state.refuse = { status, error };
      const { plan } = await core.plan(intent());
      const { jobs: [job] } = await core.execute(plan);
      expect(job.items[0], error).to.deep.include({ state, reasons: [reason] });
    }));
  });

  it('leaves items alone on a retryable gateway refusal', async () => {
    const { core, gateway } = await setup();
    gateway.state.refuse = { status: 502, error: 'backend-error' };
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(job.items[0].state).to.equal('pending');
    expect(job.items[0].retryAt).to.be.a('number');
    expect(job.connectorJobs).to.deep.equal([]);
    expect(job.state).to.equal('waiting');
  });

  it('fails the items when the vendor job is gone', async () => {
    const { core, vendor } = await setup();
    const job = await started(core);
    vendor.state.override = ({ method, url }) => (method === 'GET' && url.endsWith('/jobs/job-1') ? json(404, {}) : null);
    const next = await core.jobs.advance(ref(job));
    expect(next.job.items[0]).to.deep.include({ state: 'failed', reasons: ['not-found'] });
    expect(next.job.state).to.equal('done-with-issues');
  });

  it('reports vendor failures and cancellations per item', async () => {
    const { core, vendor } = await setup();
    const job = await started(core);
    vendor.state.override = ({ method, url }) => (method === 'GET' && url.endsWith('/jobs/job-1')
      ? json(200, { documents: [{ id: 'global:/en/a.html', lang: 'de', state: 'error' }] }) : null);
    expect((await core.jobs.advance(ref(job))).job.items[0]).to.deep.include({ state: 'failed', reasons: ['vendor-error'] });
  });
});

describe('uncertain submissions', () => {
  it('finds a submission through reconcile after a crash between submit and save', async () => {
    const world = await setup();
    const { core, da } = world;
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    const path = `${JOBS}/${job.jobId}.json`;
    const record = JSON.parse(da.read('global', path));
    record.connectorJobs[0].submit = 'pending';
    record.connectorJobs[0].state = null;
    record.items[0].state = 'pending';
    record.state = 'paused';
    da.seed('global', path, JSON.stringify(record));
    const next = await core.jobs.advance(ref(job));
    expect(next.job.connectorJobs[0]).to.deep.include({ submit: 'submitted' });
    expect(next.job.connectorJobs[0].state).to.deep.equal({ jobId: 'job-1' });
    expect(world.vendor.jobs.size).to.equal(1);
  });

  it('waits out the settle time before submitting again when the vendor job is not found', async () => {
    const clock = { now: Date.now() };
    const { core, da, vendor } = await setup({ extra: { clock: () => clock.now } });
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    const path = `${JOBS}/${job.jobId}.json`;
    const record = JSON.parse(da.read('global', path));
    record.connectorJobs[0].submit = 'pending';
    record.connectorJobs[0].pendingAt = clock.now;
    record.items[0].state = 'pending';
    record.state = 'paused';
    da.seed('global', path, JSON.stringify(record));
    vendor.jobs.clear();
    const early = await core.jobs.advance(ref(job));
    expect(early.job.connectorJobs[0].submit).to.equal('pending');
    clock.now += 6 * 60 * 1000;
    const late = await core.jobs.advance(ref(job));
    expect(late.job.connectorJobs[0].submit).to.equal('abandoned');
    expect(late.job.connectorJobs).to.have.length(2);
    expect(late.job.connectorJobs[1].submissionKey).to.not.equal(late.job.connectorJobs[0].submissionKey);
    expect(late.job.items[0].state).to.equal('translating');
  });

  it('marks a submission uncertain when the connector cannot reconcile, and resolves it', async () => {
    const { core, da, vendor } = await setup();
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    const path = `${JOBS}/${job.jobId}.json`;
    const record = JSON.parse(da.read('global', path));
    record.connectorJobs[0].submit = 'pending';
    record.items[0].state = 'pending';
    record.state = 'paused';
    da.seed('global', path, JSON.stringify(record));
    vendor.state.override = ({ method, url }) => (method === 'GET' && url.includes('?name=') ? json(500, {}) : null);
    const next = await core.jobs.advance(ref(job));
    expect(next.job.connectorJobs[0].submit).to.equal('uncertain');
    expect(next.job.items[0].reasons).to.deep.equal(['submission-uncertain']);
    vendor.state.override = null;
    const resolved = await core.jobs.resolveSubmission(ref(job), 0, 'resubmit');
    expect(resolved.job.connectorJobs[0].submit).to.equal('abandoned');
    expect(resolved.job.items[0].state).to.equal('pending');
    const again = await core.jobs.advance(ref(job));
    expect(again.job.items[0].state).to.equal('translating');
    const second = await core.jobs.resolveSubmission(ref(job), 0, 'abandon');
    expect(second.error.code).to.equal('config-invalid');
  });
});
