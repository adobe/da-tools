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
import { fail, ok } from './codes.js';
import createLegacyDetector from './legacy.js';
import createJobs from './jobs/index.js';
import createGates from './jobs/gates.js';
import createApi from './backend/index.js';
import createConfigService from './config-service.js';
import createStatusService from './status-service.js';
import { findLocation, targetLocations } from './tree.js';
import { TRANSLATION_FILE } from './paths.js';

const notImplemented = (name) => async () => fail('not-implemented', `${name} is not implemented yet.`);

const guard = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (error) {
    return fail('backend-error', error?.message ?? String(error));
  }
};

const guardAll = (object) => Object.fromEntries(Object.entries(object)
  .map(([key, value]) => [key, typeof value === 'function' ? guard(value) : value]));

const lower = (site) => String(site ?? '').trim().toLowerCase();

export default function createCore({
  org,
  fetch,
  parser,
  merge,
  connectors,
  api,
  canonicalize,
  gateway,
  allowlist,
  user,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  origins = {},
  hlx6,
  jobs: jobsProvider,
  clock = Date.now,
  log = () => {},
} = {}) {
  if (!org || typeof fetch !== 'function') throw new TypeError('createCore requires org and fetch');
  if (allowlist !== '*' && !Array.isArray(allowlist)) {
    throw new TypeError('createCore requires allowlist: an array of orgs, or \'*\'');
  }
  if (!merge || typeof merge.parse !== 'function' || typeof merge.getBlockHashes !== 'function') {
    throw new TypeError('createCore requires merge, a DaMerge instance');
  }
  const toCanonical = canonicalize ?? parser?.canonicalize;
  if (typeof toCanonical !== 'function') {
    throw new TypeError('createCore requires canonicalize (an option, or parser.canonicalize)');
  }
  const backends = api ?? createApi({
    org, fetch, hlx6, ...origins,
  });
  const getManifests = async () => {
    const loaded = await connectors?.manifests?.().catch(() => null);
    return loaded?.ok ? loaded.connectors : null;
  };
  const gatewayUrl = gateway?.replace(/\/+$/, '');
  const getHealth = async (site) => {
    if (!gatewayUrl) return null;
    try {
      const response = await fetch(`${gatewayUrl}/credential-health?org=${encodeURIComponent(org)}&site=${encodeURIComponent(site)}`, { cache: 'no-store' });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  };
  const config = createConfigService({ api: backends, getManifests, getHealth });
  const legacy = createLegacyDetector({ api: backends, config });
  const jobView = new Map();
  const view = { find: ({ site, path }) => jobView.get(`${site}:${path}`) ?? null };
  const statusService = createStatusService({
    org,
    api: backends,
    config,
    merge,
    canonicalize: toCanonical,
    clock,
    log,
    jobs: jobsProvider ?? view,
  });
  const engine = createJobs({
    org,
    api: backends,
    config,
    status: statusService,
    indexStore: statusService.indexStore,
    merge,
    connectors,
    clock,
    sleep,
    user,
    log,
    gates: createGates({ org, allowlist, legacy }),
    view: jobView,
  });

  async function credentialHealth({ site }) {
    if (!gatewayUrl) return fail('connector-unavailable', 'No gateway is configured.');
    const response = await fetch(`${gatewayUrl}/credential-health?org=${encodeURIComponent(org)}&site=${encodeURIComponent(lower(site))}`, { cache: 'no-store' });
    if (!response.ok) return fail('backend-error', `The gateway answered ${response.status}.`, { status: response.status });
    return ok({ health: await response.json() });
  }

  async function testConnection(site, connector) {
    if (!connectors) return fail('connector-unavailable', 'No connector host is configured.');
    const name = lower(site);
    const effective = await config.effectiveTranslation(name);
    if (!effective.ok) return fail('translation-config-unreadable', 'The translation config can\'t be read.');
    if (!(effective.tables.connectors ?? []).some((row) => row.id === connector)) {
      return fail('connector-not-allowed', `Connector ${connector} is not on the allowlist.`);
    }
    const { model } = await config.modelFor(name);
    const backend = await backends.backend(name);
    const candidates = [...model.locations.values()]
      .filter((location) => location.site === name && location.valid && location.source);
    const writable = [];
    await Promise.all(candidates.map(async (location) => {
      const access = await backend.permissions({ site: name, path: location.path });
      if (access.known && access.write) writable.push(location.path);
    }));
    if (!writable.length) return fail('forbidden-target', 'No target location of this site is writable.');
    const options = Object.fromEntries((effective.tables.options ?? [])
      .filter((row) => row.connector === connector).map((row) => [row.key, row.value]));
    const called = await connectors.call({
      connector, method: 'languages', input: { options }, scope: { site: name, locations: writable },
    });
    return called.ok ? ok({ languages: called.result }) : called;
  }

  async function diffSummary(site, path) {
    const backend = await backends.backend(lower(site));
    const page = await backend.source.get({ site: lower(site), path });
    if (page.status === 404) return fail('source-missing', `${site}${path} does not exist.`);
    if (!page.ok) return fail('backend-error', `Reading ${site}${path} failed with status ${page.status}`, { status: page.status });
    return ok({ summary: merge.diffSummary(page.text) });
  }

  const core = {
    config: guardAll({
      read: (site) => config.read(lower(site)),
      validate: (site, rows) => config.validate(lower(site), rows),
      write: (site, rows, options) => config.write(lower(site), rows, options),
      detectLegacy: async (site) => ok(await legacy.detect(lower(site))),
      migrate: notImplemented('config.migrate'),
    }),
    translation: guardAll({
      read: (site) => config.readTranslation(lower(site)),
      write: (target, tables, options) => config
        .writeTranslation({ site: lower(target.site) }, tables, options),
      credentialHealth,
      testConnection,
    }),
    tree: guard(async (site) => {
      const { model, partial } = await config.tree(site ? lower(site) : undefined);
      const locations = [...model.locations.values()];
      return ok({
        locations,
        relationships: locations.filter((location) => location.source)
          .map((location) => ({ source: location.source, target: location.id })),
        issues: model.issues,
        partial,
      });
    }),
    location: guard(async (site, path) => {
      const { model } = await config.modelFor(lower(site));
      return ok({ location: findLocation(model, lower(site), path) });
    }),
    targets: guard(async (site, path) => {
      const { model } = await config.modelFor(lower(site));
      const location = findLocation(model, lower(site), path);
      return ok({ targets: location ? targetLocations(model, location.id) : [] });
    }),
    status: guard((site, path) => statusService.status(lower(site), path)),
    statusMany: guard((locationId, options) => statusService.statusMany(locationId, options)),
    onStatus: statusService.onStatus,
    needsAction: guard(engine.needsAction),
    plan: guard(engine.plan),
    execute: guard(engine.execute),
    jobs: guardAll(engine.jobs),
    diffSummary: guard(diffSummary),
    clearCache: () => {
      config.clear();
      statusService.clear();
    },
    parser,
    connectors,
    constants: { TRANSLATION_FILE },
  };
  return core;
}
