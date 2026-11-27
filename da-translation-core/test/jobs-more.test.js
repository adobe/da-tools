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
  expect, page, sheet, addMeta, copyOf, LOC, TRANS,
} from './helpers.js';
import {
  setup, SRC, DE, JOBS,
} from './jobs-helpers.js';

const intent = (extra = {}) => ({ action: 'translate', pages: [{ site: 'global', path: SRC }], ...extra });
const ref = (job) => ({ site: job.site, jobId: job.jobId });
const run = async (core, extra) => {
  const { plan } = await core.plan(intent(extra));
  return (await core.execute(plan)).jobs[0];
};
const finish = async (core, job) => {
  let current = job;
  for (let i = 0; i < 5 && ['running', 'paused', 'waiting'].includes(current.state); i += 1) {
    current = (await core.jobs.advance(ref(current))).job;
  }
  return current;
};

describe('applying translations', () => {
  it('keeps local edits with smart-overwrite and records the counts', async () => {
    const { core, da } = await setup();
    const first = await finish(core, await run(core));
    expect(first.state).to.equal('done');
    da.seed('global', DE, da.read('global', DE).replace('SECOND PARAGRAPH', 'My own words'));
    da.seed('global', SRC, page(['Welcome to Acme', 'Second paragraph', 'Third one']));
    const second = await finish(core, await run(core));
    expect(second.state).to.equal('done');
    const html = da.read('global', DE);
    expect(html).to.include('My own words');
    expect(html).to.include('THIRD ONE');
    expect(second.items[0].report.keptLocal).to.be.greaterThan(0);
  });

  it('turns conflicts into a needs-review item and keeps the job waiting on it', async () => {
    const { core, da } = await setup({
      rows: [
        { path: '/en', language: 'en-US' },
        { path: '/de', language: 'de', source: '/en', modes: 'translate', conflictBehaviors: 'merge' },
      ],
    });
    await finish(core, await run(core));
    da.seed('global', DE, da.read('global', DE).replace('SECOND PARAGRAPH', 'My own words'));
    da.seed('global', SRC, page(['Welcome to Acme', 'Second paragraph changed']));
    const job = await finish(core, await run(core));
    expect(job.items[0].state).to.equal('needs-review');
    expect(job.items[0].report.needsReview).to.be.greaterThan(0);
    expect(da.read('global', DE)).to.match(/da-diff-(added|deleted)/);
  });

  it('applies a translation even though the source changed meanwhile, and shows the page as behind', async () => {
    const { core, da, vendor } = await setup();
    const job = await run(core);
    da.seed('global', SRC, page(['Welcome to Acme', 'Edited while translating']));
    const done = await finish(core, job);
    expect(done.state).to.equal('done');
    expect(da.read('global', DE)).to.include('SECOND PARAGRAPH');
    expect((await core.status('global', DE)).sync).to.equal('behind');
    expect(vendor.state.calls.filter((call) => call.startsWith('POST /jobs'))).to.have.length(1);
  });

  it('marks the item stale-plan when the target was deleted after planning an update', async () => {
    const { core, da } = await setup();
    await finish(core, await run(core));
    da.seed('global', SRC, page(['Welcome to Acme', 'Newer']));
    const job = await run(core);
    da.store.delete(da.key('global', DE));
    const done = await finish(core, job);
    expect(done.items[0]).to.deep.include({ state: 'stale-plan' });
    expect(done.state).to.equal('done-with-issues');
    expect(da.read('global', DE)).to.equal(null);
    const retried = await core.jobs.retry(ref(done));
    expect(retried.job.items[0].state).to.equal('translating');
    const again = await finish(core, retried.job);
    expect(again.items[0].state).to.equal('done');
    expect(da.read('global', DE)).to.include('NEWER');
  });

  it('re-plans once on a 412, then marks the item stale-plan', async () => {
    const { core, da } = await setup();
    await finish(core, await run(core));
    da.seed('global', SRC, page(['Welcome to Acme', 'Newer']));
    const job = await run(core);
    let refused = 0;
    da.state.fail = (url, init) => {
      if (init.method === 'PUT' && url.pathname === '/source/org/global/de/a.html') {
        refused += 1;
        return new Response('', { status: 412 });
      }
      return null;
    };
    const done = await finish(core, job);
    expect(refused).to.equal(2);
    expect(done.items[0].state).to.equal('stale-plan');
  });

  it('forbids the item for the creator and waits for someone else on a 403', async () => {
    const forbidden = await setup();
    const job = await run(forbidden.core);
    forbidden.da.deny('global', '/de/a.html', { write: false });
    const done = await finish(forbidden.core, job);
    expect(done.items[0]).to.deep.include({ state: 'forbidden', reasons: ['forbidden-target'] });
    const other = await setup({ extra: { user: 'jane' } });
    const started = await run(other.core);
    other.da.deny('global', '/de/a.html', { write: false });
    const record = JSON.parse(other.da.read('global', `${JOBS}/${started.jobId}.json`));
    other.da.seed('global', `${JOBS}/${started.jobId}.json`, JSON.stringify({ ...record, createdBy: 'bob' }));
    const waiting = await finish(other.core, started);
    expect(waiting.items[0]).to.deep.include({ state: 'pending', reasons: ['advancer-forbidden'] });
    expect(waiting.state).to.equal('paused');
  });

  it('retries a backend error three times, then fails the item', async () => {
    const { core, da } = await setup();
    const job = await run(core);
    let puts = 0;
    da.state.fail = (url, init) => {
      if (init.method === 'PUT' && url.pathname === '/source/org/global/de/a.html') {
        puts += 1;
        return new Response('', { status: 503 });
      }
      return null;
    };
    const done = await finish(core, job);
    expect(puts).to.equal(3);
    expect(done.items[0]).to.deep.include({ state: 'failed', reasons: ['backend-error'] });
  });
});

describe('destructive items', () => {
  const rows = [
    { path: '/en', language: 'en-US' },
    { path: '/de', language: 'de', source: '/en', modes: 'translate', conflictBehaviors: 'overwrite' },
  ];

  it('waits for a confirmation at apply time even when the plan was confirmed', async () => {
    const { core, da } = await setup({ rows });
    da.seed('global', DE, page('Mine'));
    const { plan } = await core.plan(intent());
    expect(plan.items[0].destructive).to.equal(true);
    const { jobs: [job] } = await core.execute(plan, { confirm: true });
    const waiting = await finish(core, job);
    expect(waiting.items[0]).to.deep.include({ state: 'translating', reasons: ['needs-confirmation'], destructive: true });
    expect(waiting.state).to.equal('paused');
    expect(da.read('global', DE)).to.equal(page('Mine'));
  });

  it('needs confirmDestructive for a target that changed after the plan', async () => {
    const { core, da } = await setup({ rows });
    da.seed('global', DE, page('Mine'));
    const { plan } = await core.plan(intent());
    da.seed('global', DE, page('Mine, edited meanwhile'));
    const { jobs: [job] } = await core.execute(plan, { confirm: true });
    const waiting = await finish(core, job);
    expect(waiting.items[0]).to.deep.include({ state: 'translating', reasons: ['needs-confirmation'] });
    expect(waiting.state).to.equal('paused');
    const etag = (await (await import('../src/backend/helix5.js')).default({ org: 'org', fetch: da.fetch }).source.get({ site: 'global', path: DE })).etag;
    const confirmed = await core.jobs.advance(ref(waiting), { confirmDestructive: [{ key: 'global:/de/a.html', targetEtag: etag }] });
    const done = await finish(core, confirmed.job);
    expect(done.state).to.equal('done');
    expect(da.read('global', DE)).to.include('WELCOME');
  });

  it('does not accept a confirmation for another ETag', async () => {
    const { core, da } = await setup({ rows });
    da.seed('global', DE, page('Mine'));
    const { plan } = await core.plan(intent());
    da.seed('global', DE, page('Edited'));
    const { jobs: [job] } = await core.execute(plan, { confirm: true });
    const waiting = await finish(core, job);
    const wrong = await core.jobs.advance(ref(waiting), { confirmDestructive: [{ key: 'global:/de/a.html', targetEtag: '"nope"' }] });
    expect(wrong.job.items[0].reasons).to.deep.equal(['needs-confirmation']);
  });
});

describe('config changes in flight', () => {
  it('blocks items whose relationship changed, and only translate items on a translation error', async () => {
    const { core, da } = await setup();
    const job = await run(core);
    da.seed('global', TRANS, sheet({ connectors: [{ id: 'sample' }], routing: [] }));
    const next = await core.jobs.advance(ref(job));
    expect(next.job.items[0]).to.deep.include({ state: 'blocked', reasons: ['config-invalid'] });
    expect(next.job.state).to.equal('done-with-issues');
  });

  it('blocks items when the language or the conflict behavior is no longer allowed', async () => {
    const one = await setup();
    const job = await run(one.core);
    one.da.seed('global', LOC, sheet({ locations: [{ path: '/en', language: 'en-US' }, { path: '/de', language: 'fr', source: '/en', modes: 'translate' }] }));
    expect((await one.core.jobs.advance(ref(job))).job.items[0].reasons).to.deep.equal(['config-changed']);
    const two = await setup();
    const second = await run(two.core);
    two.da.seed('global', LOC, sheet({ locations: [{ path: '/en', language: 'en-US' }, { path: '/de', language: 'de', source: '/en', modes: 'translate', conflictBehaviors: 'merge' }] }));
    expect((await two.core.jobs.advance(ref(second))).job.items[0].reasons).to.deep.equal(['config-changed']);
  });

  it('ignores unrelated config changes', async () => {
    const { core, da } = await setup();
    const job = await run(core);
    da.seed('global', LOC, sheet({ locations: [{ path: '/en', language: 'en-US', label: 'English' }, { path: '/de', language: 'de', source: '/en', modes: 'translate', label: 'Deutsch' }] }));
    expect((await core.jobs.advance(ref(job))).job.items[0].state).to.equal('translating');
  });

  it('blocks translate items when the effective translation config switches', async () => {
    const { core, da } = await setup();
    const job = await run(core);
    da.seed('global', TRANS, sheet({ use: [{ site: 'shared' }] }));
    da.seed('shared', TRANS, sheet({
      connectors: [{ id: 'sample' }],
      routing: [{ language: '*', connector: 'sample' }],
      credentials: [{ connector: 'sample', field: 'apiKey', sealed: '{"kid":"1"}' }],
    }));
    const next = await core.jobs.advance(ref(job));
    expect(next.job.items[0]).to.deep.include({ state: 'blocked', reasons: ['config-changed'] });
  });
});

describe('job management', () => {
  it('lists, gets, archives and cancels jobs', async () => {
    const { core, da, vendor } = await setup();
    const job = await run(core);
    const listed = await core.jobs.list('global', { active: true });
    expect(listed.jobs).to.have.length(1);
    expect(listed.jobs[0]).to.deep.include({ jobId: job.jobId, state: 'waiting', action: 'translate' });
    expect(listed.jobs[0].counts).to.deep.equal({ translating: 1 });
    expect((await core.jobs.get(ref(job))).job.jobId).to.equal(job.jobId);
    expect((await core.jobs.get({ site: 'global', jobId: 'nope' })).error.code).to.equal('config-invalid');
    const cancelled = await core.jobs.cancel(ref(job));
    expect(cancelled.job.state).to.equal('cancelled');
    expect(cancelled.job.items[0]).to.deep.include({ state: 'cancelled', reasons: ['cancelled'] });
    expect(vendor.state.calls).to.include('POST /jobs/job-1/cancel');
    expect((await core.jobs.advance(ref(job))).job.state).to.equal('cancelled');
    expect((await core.jobs.retry(ref(job))).error.code).to.equal('cancelled');
    expect((await core.jobs.list('global', { active: true })).jobs).to.deep.equal([]);
    expect((await core.jobs.list('global', {})).jobs).to.have.length(1);
    await core.jobs.archive(ref(job), true);
    expect((await core.jobs.list('global', {})).jobs).to.deep.equal([]);
    const archived = await core.jobs.list('global', { archived: true });
    expect(archived.jobs[0].archivedAt).to.be.a('number');
    await core.jobs.archive(ref(job), false);
    expect((await core.jobs.list('global', {})).jobs).to.have.length(1);
    expect(da.read('global', `${JOBS}/${job.jobId}.json`)).to.be.a('string');
  });

  it('removes the job from the index when it ends, and tracks it while it is active', async () => {
    const { core, da } = await setup();
    const job = await run(core);
    const path = '/.da/loc/index/de/index.json';
    const during = JSON.parse(da.read('global', path));
    expect(during.jobs).to.deep.equal([{ ref: ref(job), items: [DE] }]);
    expect(during.pending[DE]).to.deep.equal({ job: ref(job) });
    expect((await core.status('global', DE)).job).to.deep.equal({ ref: ref(job), state: 'translating' });
    await finish(core, job);
    const after = JSON.parse(da.read('global', path));
    expect(after.jobs).to.deep.equal([]);
    expect(after.pending).to.deep.equal({});
    expect((await core.status('global', DE)).job).to.equal(null);
  });

  it('shows Needs action counts from the index and the job records', async () => {
    const { core, da } = await setup();
    da.seed('global', '/en/b.html', page('B'));
    await (await core.statusMany('global:/de', { folder: '/de' })).done;
    const job = await run(core);
    const result = await core.needsAction({ site: 'global' });
    const groups = Object.fromEntries(result.groups.map((group) => [group.id, group.count]));
    expect(groups.notCopied).to.be.greaterThan(0);
    expect(groups.failedOrBlocked).to.equal(0);
    expect(groups.config).to.equal(0);
    expect(job.state).to.equal('waiting');
  });
});
