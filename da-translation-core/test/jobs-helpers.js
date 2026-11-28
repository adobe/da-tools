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
  createFakeDa, makeCore, sheet, page, createStubVendor, createFakeGateway, readFixture, LOC, TRANS,
} from './helpers.js';
import createConnectorHost from '../src/host/host.js';

const connector = (await import('./fixtures/sample/1.0.0/connector.js')).default;
const manifest = JSON.parse(await readFixture('./fixtures/sample/1.0.0/connector.json'));

export const SRC = '/en/a.html';
export const DE = '/de/a.html';
export const JOBS = '/.da/loc/jobs';

export async function setup({
  rows, extra = {}, vendorOptions = {}, hlx6 = false, without = [],
} = {}) {
  const da = createFakeDa({ sites: { global: { hlx6 } } });
  da.seed('global', LOC, sheet({
    locations: rows ?? [
      { path: '/en', language: 'en-US' },
      { path: '/de', language: 'de', source: '/en', modes: 'translate' },
    ],
  }));
  da.seed('global', TRANS, sheet({
    connectors: [{ id: 'sample' }],
    routing: [{ language: '*', connector: 'sample' }],
    options: [{ connector: 'sample', key: 'project', value: 'demo' }],
    credentials: [{ connector: 'sample', field: 'apiKey', sealed: JSON.stringify({ kid: '1', iv: 'a', ct: 'b' }) }],
    'dnt-content-rules': [{ content: 'Acme' }],
  }));
  da.seed('global', SRC, page(['Welcome to Acme', 'Second paragraph']));
  const vendor = createStubVendor();
  Object.assign(vendor.state, vendorOptions);
  const gateway = await createFakeGateway({
    da,
    vendor,
    manifest,
    connector: Object.fromEntries(Object.entries(connector)
      .filter(([name]) => !without.includes(name))),
  });
  const connectors = createConnectorHost({
    org: 'org', gateway: 'https://gw.test', fetch: gateway.fetch, runtime: gateway.runtime,
  });
  const core = await makeCore(da, {
    fetch: gateway.fetch, connectors, gateway: 'https://gw.test', sleep: async () => {}, user: 'jane', ...extra,
  });
  return {
    da, vendor, gateway, connectors, core,
  };
}
