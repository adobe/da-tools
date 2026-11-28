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
  expect, page,
} from './helpers.js';
import {
  setup, SRC, DE, JOBS,
} from './jobs-helpers.js';
import { indexPath } from '../src/paths.js';
import { fingerprint } from '../src/hashing.js';

const intent = (extra = {}) => ({ action: 'translate', pages: [{ site: 'global', path: SRC }], ...extra });

[false, true].forEach((hlx6) => describe(`translate: plan, execute, advance on Helix ${hlx6 ? 6 : 5}`, () => {
  it('plans one translate item with ETags, a snapshot and a fingerprint', async () => {
    const { core } = await setup({ hlx6 });
    const result = await core.plan(intent());
    expect(result.ok).to.equal(true);
    const { plan } = result;
    expect(plan.items).to.have.length(1);
    expect(plan.items[0]).to.deep.include({
      key: 'global:/de/a.html', op: 'translate', expect: 'create', locationId: 'global:/de', depth: 0, parentKey: null,
    });
    expect(plan.items[0].source).to.deep.include({ site: 'global', path: SRC });
    expect(plan.items[0].source.etag).to.match(/^"/);
    expect(plan.snapshot[0]).to.deep.include({ locationId: 'global:/de', connector: 'sample', translationScope: 'site' });
    expect(plan.snapshot[0].configETags.target).to.match(/^"/);
    expect(plan.fingerprint).to.match(/^[0-9a-f]{64}$/);
    expect(plan.confirm).to.deep.equal({ required: false, message: '' });
    expect(plan.createdBy).to.equal('jane');
    expect(plan.summary).to.deep.include({ sites: ['global'], languages: ['de'] });
  });

  it('runs a translation from plan to a translated page', async () => {
    const { core, da, vendor, gateway } = await setup({ hlx6 });
    const { plan } = await core.plan(intent({ title: 'Launch' }));
    const started = await core.execute(plan);
    expect(started.ok, JSON.stringify(started)).to.equal(true);
    expect(started.jobs).to.have.length(1);
    const [first] = started.jobs;
    expect(first).to.deep.include({ site: 'global', state: 'waiting', title: 'Launch', action: 'translate', createdBy: 'jane', lease: null });
    expect(first.items[0]).to.deep.include({ key: 'global:/de/a.html', state: 'translating' });
    expect(first.connectorJobs[0]).to.deep.include({ connector: 'sample', version: '1.0.0', sourceLang: 'en-US', submit: 'submitted' });
    expect(first.connectorJobs[0].langs).to.deep.equal(['de']);
    expect(first.connectorJobs[0].state).to.deep.equal({ jobId: 'job-1' });
    expect(first.connectorJobs[0].sourceRevisions['global:/de/a.html']).to.match(/^[0-9a-f]{64}$/);
    expect(da.read('global', `${JOBS}/${first.jobId}.json`)).to.be.a('string');
    expect(da.read('global', DE)).to.equal(null);

    const sentDoc = JSON.parse(vendor.jobs.get('job-1').documents[0].html ? JSON.stringify(vendor.jobs.get('job-1').documents[0]) : '{}');
    expect(sentDoc.html).to.match(/<span[^>]*translate="no"[^>]*>Acme<\/span>/);
    expect(vendor.jobs.get('job-1').targets).to.deep.equal(['de']);
    expect(gateway.egress[0].scope).to.deep.equal({ org: 'org', site: 'global', locations: ['/de'] });

    const middle = await core.status('global', DE);
    expect(middle).to.include({ relationState: 'not-created' });

    const waiting = await core.jobs.advance({ site: 'global', jobId: first.jobId });
    expect(waiting.job.state).to.equal('waiting');
    expect(waiting.job.connectorJobs[0].status.de).to.deep.equal({ status: 'in-progress', progress: 0.4 });
    expect(da.read('global', DE)).to.equal(null);
    const advanced = await core.jobs.advance({ site: 'global', jobId: first.jobId });
    expect(advanced.ok, JSON.stringify(advanced)).to.equal(true);
    const { job } = advanced;
    expect(job.state).to.equal('done');
    expect(job.items[0]).to.deep.include({ state: 'done' });
    expect(job.items[0].report).to.deep.equal({ applied: 2, keptLocal: 0, needsReview: 0 });
    expect(job.lease).to.equal(null);

    const html = da.read('global', DE);
    expect(html).to.include('WELCOME TO');
    expect(html).to.include('SECOND PARAGRAPH');
    expect(html).to.include('Acme');
    expect(html).to.not.include('dnt-text');
    expect(html).to.not.include('translate="no"');
    expect(html).to.match(/translatesource/i);
    const record = JSON.parse(da.read('global', `${JOBS}/${first.jobId}.json`));
    expect(record.state).to.equal('done');

    const sourceHash = job.connectorJobs[0].sourceRevisions['global:/de/a.html'];
    expect(html).to.include(sourceHash);
    const after = await core.status('global', DE);
    expect(after).to.include({ relationState: 'copied', sync: 'current', customized: false });
    expect(after.lastCopy).to.deep.include({ by: 'jane' });
    expect(after.lastCopy.counts).to.deep.equal({ applied: 2, keptLocal: 0, needsReview: 0 });
    expect(JSON.parse(da.read('global', indexPath('/de'))).jobs).to.deep.equal([]);
    expect(fingerprint).to.be.a('function');
  });

  it('refuses to plan again as up to date after the translation, and plans an update after a source change', async () => {
    const { core, da } = await setup({ hlx6 });
    const { plan } = await core.plan(intent());
    const { jobs: [first] } = await core.execute(plan);
    await core.jobs.advance({ site: 'global', jobId: first.jobId });
    await core.jobs.advance({ site: 'global', jobId: first.jobId });
    expect((await core.plan(intent())).plan.items[0].expect).to.equal('up-to-date');
    da.seed('global', SRC, page(['Welcome to Acme', 'Changed paragraph']));
    expect((await core.plan(intent())).plan.items[0].expect).to.equal('update');
  });
}));
