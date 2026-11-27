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
  expect, page, sheet, addMeta, copyOf, LOC,
} from './helpers.js';
import { setup, SRC, DE } from './jobs-helpers.js';

const intent = (extra = {}) => ({ action: 'translate', pages: [{ site: 'global', path: SRC }], ...extra });

describe('plan', () => {
  it('refuses actions that are not built yet', async () => {
    const { core } = await setup();
    expect((await core.plan({ action: 'copy', pages: [] })).error.code).to.equal('not-implemented');
    expect((await core.plan({ action: 'translate' })).error.code).to.equal('config-invalid');
  });

  it('refuses an org that is not on the allowlist, in plan and execute', async () => {
    const { core } = await setup({ extra: { allowlist: ['other'] } });
    expect((await core.plan(intent())).error.code).to.equal('org-not-allowed');
    const open = await setup();
    const { plan } = await open.core.plan(intent());
    const closed = await setup({ extra: { allowlist: ['other'] } });
    expect((await closed.core.execute(plan)).error.code).to.equal('org-not-allowed');
    expect((await (await setup({ extra: { allowlist: ['org'] } })).core.plan(intent())).ok).to.equal(true);
  });

  it('refuses sites with the old loc config and no migration marker', async () => {
    const { core, da } = await setup();
    da.seed('global', '/.da/translate.json', '{}');
    const result = await core.plan(intent());
    expect(result.error).to.deep.include({ code: 'legacy-config-not-migrated' });
    expect(result.error.details).to.deep.equal({ site: 'global' });
    da.seed('global', LOC, sheet({
      locations: [{ path: '/en', language: 'en-US' }, { path: '/de', language: 'de', source: '/en', modes: 'translate' }],
      meta: [{ key: 'migratedFrom', value: 'loc' }],
    }));
    core.clearCache();
    expect((await core.plan(intent())).ok).to.equal(true);
  });

  it('expands a folder, honors targets, and skips a relationship without translate', async () => {
    const { core, da } = await setup({
      rows: [
        { path: '/en', language: 'en-US' },
        { path: '/de', language: 'de', source: '/en', modes: 'translate' },
        { path: '/fr', language: 'fr', source: '/en', modes: 'copy' },
      ],
    });
    da.seed('global', '/en/b.html', page('B'));
    da.seed('global', '/en/sub/c.html', page('C'));
    const { plan } = await core.plan({ action: 'translate', pages: { site: 'global', folder: '/en', recursive: true } });
    const keys = plan.items.map((item) => `${item.key}:${item.expect}:${item.reasons.join()}`);
    expect(keys).to.include.members([
      'global:/de/a.html:create:', 'global:/de/b.html:create:', 'global:/de/sub/c.html:create:',
      'global:/fr/a.html:skipped:mode-not-allowed',
    ]);
    const only = (await core.plan(intent({ targets: ['global:/de'] }))).plan;
    expect(only.items.map((item) => item.key)).to.deep.equal(['global:/de/a.html']);
  });

  it('marks missing sources, forbidden targets and unreadable sources', async () => {
    const { core, da } = await setup();
    da.seed('global', '/en/missing-target.html', page('x'));
    expect((await core.plan(intent({ pages: [{ site: 'global', path: '/en/none.html' }] }))).plan.items[0])
      .to.deep.include({ expect: 'skipped', reasons: ['source-missing'] });
    da.deny('global', '/de', { write: false });
    expect((await core.plan(intent())).plan.items[0]).to.deep.include({ expect: 'forbidden', reasons: ['forbidden-target'] });
    da.denied.length = 0;
    da.deny('global', '/.da/loc/jobs', { write: false });
    expect((await core.plan(intent())).plan.items[0]).to.deep.include({ expect: 'forbidden', reasons: ['no-loc-write'] });
  });

  it('flags a disallowed conflict behavior, a pending source review, and a job in flight', async () => {
    const { core, da } = await setup();
    expect((await core.plan(intent({ conflictBehavior: 'overwrite' }))).plan.items[0])
      .to.deep.include({ expect: 'blocked', reasons: ['conflict-behavior-not-allowed'] });
    da.seed('global', SRC, page('<da-diff-added>Marked</da-diff-added>'));
    expect((await core.plan(intent())).plan.items[0]).to.deep.include({ expect: 'blocked', reasons: ['source-pending-review'] });
    da.seed('global', SRC, page('Plain'));
    da.seed('global', '/.da/loc/index/de/index.json', JSON.stringify({
      version: 1, hashVersion: 1, configKey: 'global:/en|de|translate', pending: {}, status: {}, jobs: [{ ref: { site: 'global', jobId: 'x' }, items: [DE] }],
    }));
    expect((await core.plan(intent())).plan.items[0]).to.deep.include({ expect: 'blocked', reasons: ['job-in-flight'] });
  });

  it('plans an update with conflicts likely, and a destructive overwrite that needs confirmation', async () => {
    const rows = [
      { path: '/en', language: 'en-US' },
      { path: '/de', language: 'de', source: '/en', modes: 'translate', conflictBehaviors: 'overwrite,smart-overwrite' },
    ];
    const { core, da } = await setup({ rows });
    da.seed('global', DE, page('Mine'));
    const first = (await core.plan(intent())).plan;
    expect(first.items[0]).to.deep.include({ expect: 'conflicts-likely', destructive: true, conflictBehavior: 'overwrite' });
    expect(first.confirm.required).to.equal(true);
    expect(first.confirm.message).to.match(/1 page/);
    expect((await core.execute(first)).error.code).to.equal('needs-confirmation');
    const smart = (await core.plan(intent({ conflictBehavior: 'smart-overwrite' }))).plan;
    expect(smart.items[0]).to.deep.include({ destructive: false });
    expect(smart.confirm.required).to.equal(false);
    da.seed('global', DE, addMeta(await copyOf(page('Eins'), { path: '/org/global/de/a.html' }), {}));
  });

  it('skips a suspended target and stops the cascade there', async () => {
    const rows = [
      { path: '/en', language: 'en-US' },
      { path: '/de', language: 'de', source: '/en', modes: 'translate' },
      { path: '/de/at', language: 'de-AT', source: '/de', modes: 'copy' },
    ];
    const { core, da } = await setup({ rows });
    da.seed('global', DE, addMeta(await copyOf(page('Eins'), { path: '/org/global/de/a.html' }), { 'msm-suspended': '2026-11-20T10:00:00Z|jane' }));
    const { plan } = await core.plan(intent());
    expect(plan.items.map((item) => [item.key, item.expect, item.reasons[0]])).to.deep.equal([
      ['global:/de/a.html', 'skipped', 'target-suspended'],
    ]);
  });

  it('cascades into a copy child that waits on its parent', async () => {
    const rows = [
      { path: '/en', language: 'en-US' },
      { path: '/de', language: 'de', source: '/en', modes: 'translate' },
      { path: '/de-at', language: 'de-AT', source: '/de', modes: 'copy' },
    ];
    const { core } = await setup({ rows });
    const { plan } = await core.plan(intent());
    expect(plan.items.map((item) => [item.key, item.op, item.expect, item.depth, item.parentKey])).to.deep.equal([
      ['global:/de/a.html', 'translate', 'create', 0, null],
      ['global:/de-at/a.html', 'copy', 'create', 1, 'global:/de/a.html'],
    ]);
    const flat = (await core.plan(intent({ cascade: false }))).plan;
    expect(flat.items).to.have.length(1);
  });

  it('changes the fingerprint when an ETag changes', async () => {
    const { core, da } = await setup();
    const one = (await core.plan(intent())).plan;
    expect((await core.plan(intent())).plan.fingerprint).to.equal(one.fingerprint);
    da.seed('global', SRC, page('Changed'));
    expect((await core.plan(intent())).plan.fingerprint).to.not.equal(one.fingerprint);
  });
});
