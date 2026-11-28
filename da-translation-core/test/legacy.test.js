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
  expect, createFakeDa, makeCore, sheet, LOC,
} from './helpers.js';

function world() {
  const da = createFakeDa({ sites: { s: {} } });
  da.seed('s', LOC, sheet({ locations: [{ path: '/', language: 'en' }] }));
  return da;
}

describe('config.detectLegacy', () => {
  it('finds nothing on a site set up for the new system', async () => {
    const core = await makeCore(world());
    expect(await core.config.detectLegacy('s')).to.deep.include({
      ok: true, legacy: false, sources: [], activeProjects: [], blockers: [], migrated: false,
    });
  });

  it('finds the old loc config and its active projects', async () => {
    const da = world();
    da.seed('s', '/.da/translate.json', '{}');
    da.seed('s', '/.da/translation/active/p1.json', '{}');
    const result = await (await makeCore(da)).config.detectLegacy('s');
    expect(result).to.deep.include({ legacy: true, sources: ['loc-site'], migrated: false });
    expect(result.activeProjects).to.deep.equal(['/.da/translation/active/p1.json']);
    expect(result.blockers).to.deep.equal(['active-loc-projects']);
  });

  it('reports the migration marker and a missing write permission', async () => {
    const da = world();
    da.seed('s', '/.da/translate.json', '{}');
    da.seed('s', LOC, sheet({
      locations: [{ path: '/', language: 'en' }], meta: [{ key: 'migratedFrom', value: 'loc' }],
    }));
    da.deny('s', '/.da/loc/config', { write: false });
    const result = await (await makeCore(da)).config.detectLegacy('s');
    expect(result.migrated).to.equal(true);
    expect(result.blockers).to.have.members(['no-config-write', 'already-migrated']);
  });
});
