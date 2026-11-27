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
const finish = async (core, job, rounds = 6) => {
  let current = job;
  for (let i = 0; i < rounds && ['running', 'paused', 'waiting'].includes(current.state); i += 1) {
    current = (await core.jobs.advance(ref(current))).job;
  }
  return current;
};

const rows = [
  { path: '/en', language: 'en-US' },
  { path: '/de', language: 'de', source: '/en', modes: 'translate' },
  { path: '/de-at', language: 'de-AT', source: '/de', modes: 'copy' },
];

describe('cascades', () => {
  it('copies into the child after the translation was applied', async () => {
    const { core, da } = await setup({ rows });
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(job.items.map((item) => [item.key, item.state])).to.deep.equal([
      ['global:/de/a.html', 'translating'], ['global:/de-at/a.html', 'pending'],
    ]);
    const done = await finish(core, job);
    expect(done.state).to.equal('done');
    expect(done.items.map((item) => item.state)).to.deep.equal(['done', 'done']);
    expect(da.read('global', '/de-at/a.html')).to.include('WELCOME TO');
    expect(da.read('global', '/de-at/a.html')).to.include('rolloutbase');
    expect((await core.status('global', '/de-at/a.html')).sync).to.equal('current');
  });

  it('blocks the child while its parent failed, and runs it after a retry of the parent', async () => {
    const { core, da, vendor } = await setup({ rows });
    vendor.state.override = ({ method, url }) => (method === 'POST' && url.endsWith('/jobs') ? { status: 401, headers: {}, body: '' } : null);
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    expect(job.items.map((item) => [item.state, item.reasons[0]])).to.deep.equal([['failed', 'auth-failed'], ['blocked', 'parent-failed']]);
    expect(job.state).to.equal('done-with-issues');
    vendor.state.override = null;
    const retried = await core.jobs.retry(ref(job));
    expect(retried.job.state).to.equal('paused');
    const done = await finish(core, retried.job);
    expect(done.state).to.equal('done');
    expect(da.read('global', '/de-at/a.html')).to.be.a('string');
  });

  it('keeps the child blocked while the parent has an open review, and releases it once resolved', async () => {
    const withMerge = [
      rows[0],
      { ...rows[1], conflictBehaviors: 'merge' },
      rows[2],
    ];
    const { core, da } = await setup({ rows: withMerge });
    await finish(core, (await core.execute((await core.plan(intent())).plan)).jobs[0]);
    da.seed('global', '/de/a.html', da.read('global', '/de/a.html').replace('SECOND PARAGRAPH', 'My own words'));
    da.seed('global', SRC, page(['Welcome to Acme', 'Second paragraph changed']));
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    const reviewed = await finish(core, job);
    expect(reviewed.items[0].state).to.equal('needs-review');
    expect(reviewed.items[1]).to.deep.include({ state: 'blocked', reasons: ['global:/de/a.html'] });
    expect(reviewed.state).to.equal('waiting');
    da.seed('global', '/de/a.html', page(['WELCOME TO Acme', 'Resolved']));
    const released = await finish(core, reviewed);
    expect(released.items[0].state).to.equal('done');
    expect(released.items[1].state).to.equal('done');
    expect(released.state).to.equal('done');
  });

  it('creates a follow-up job in another site once the parent items finished', async () => {
    const { core, da } = await setup({ rows });
    da.state.sites.brand = {};
    da.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'de', source: 'global:/de', modes: 'copy' }] }));
    const { plan } = await core.plan(intent({ cascade: true }));
    const keys = plan.items.map((item) => item.key);
    expect(keys).to.include.members(['global:/de/a.html', 'brand:/a.html']);
    const { jobs: [job] } = await core.execute(plan);
    expect(job.followUps).to.have.length(1);
    expect(job.followUps[0]).to.deep.include({ site: 'brand', state: 'pending', jobId: `${job.jobId}-brand` });
    expect(job.followUps[0].items[0]).to.deep.include({ key: 'brand:/a.html', parentKey: 'global:/de/a.html' });
    expect(da.read('brand', `${JOBS}/${job.jobId}-brand.json`)).to.equal(null);
    const done = await finish(core, job);
    expect(done.state).to.equal('done');
    expect(done.followUps[0].state).to.equal('created');
    const child = JSON.parse(da.read('brand', `${JOBS}/${job.jobId}-brand.json`));
    expect(child).to.deep.include({ state: 'paused', groupId: job.groupId });
    expect(child.parent).to.deep.equal({ site: 'global', jobId: job.jobId });
    expect(child.items[0]).to.deep.include({ key: 'brand:/a.html', state: 'pending' });
    const finished = await finish(core, child);
    expect(finished.state).to.equal('done');
    expect(da.read('brand', '/a.html')).to.include('WELCOME TO');
    expect((await core.jobs.list('brand', {})).jobs[0].parent).to.deep.equal({ site: 'global', jobId: job.jobId });
  });

  it('skips follow-up items when the parent did not leave a page', async () => {
    const { core, da, vendor } = await setup({ rows });
    da.state.sites.brand = {};
    da.seed('brand', LOC, sheet({ locations: [{ path: '/', language: 'de', source: 'global:/de', modes: 'copy' }] }));
    vendor.state.override = ({ method, url }) => (method === 'POST' && url.endsWith('/jobs') ? { status: 401, headers: {}, body: '' } : null);
    const { plan } = await core.plan(intent());
    const { jobs: [job] } = await core.execute(plan);
    const done = await finish(core, job);
    const child = JSON.parse(da.read('brand', `${JOBS}/${job.jobId}-brand.json`));
    expect(child.items[0]).to.deep.include({ state: 'skipped', reasons: ['parent-failed'] });
    expect(done.followUps[0].state).to.equal('created');
  });
});
