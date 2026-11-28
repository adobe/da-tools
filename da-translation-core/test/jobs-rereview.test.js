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
import { expect, page } from './helpers.js';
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
