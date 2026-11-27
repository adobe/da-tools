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
import createIndexStore, { entryFromStatus } from './index-store.js';
import { createPageAnalyzer } from './hashing.js';
import { computeStatus, actionsFor, publishState } from './status-compute.js';
import {
  findLocation, sourcePage, targetPath,
} from './tree.js';
import { siteOf } from './paths.js';

const CONCURRENCY = 4;
const QUIET = { withPublish: false };
const PUBLISH_TTL_MS = 5 * 60 * 1000;

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

const second = (value) => (value === null || value === undefined ? null : Math.floor(value / 1000));

const relationFor = (location, exists) => {
  if (!location.source) return 'root';
  return exists ? 'copied' : 'not-created';
};

const isPage = (item) => !item.isFolder && item.name.endsWith('.html');

const SYNC_REASONS = {
  'pending-review': ['pending-review'],
  'source-pending-review': ['source-pending-review'],
  'source-missing': ['source-missing'],
  translating: ['translating'],
};

export default function createStatusService({
  org, api, config, merge, canonicalize, clock = Date.now, log = () => {}, jobs = null,
}) {
  const analyze = createPageAnalyzer({ merge, canonicalize });
  const indexStore = createIndexStore({ api });
  const listeners = new Set();
  const noIndexWrite = new Set();

  const equivalent = (location, sourceRef) => [...new Set([
    location.site, sourceRef?.site ?? (location.source ? siteOf(location.source) : location.site),
  ])];

  async function loadPage(site, path, equivalentSites) {
    const backend = await api.backend(site);
    const result = await backend.source.get({ site, path });
    if (result.status === 404) return { exists: false };
    if (result.status === 401 || result.status === 403) return { exists: false, forbidden: true };
    if (!result.ok) return { exists: false, failed: result.status };
    return {
      exists: true,
      etag: result.etag,
      lastModified: result.lastModified,
      actions: result.actions,
      analysis: await analyze(result.text, { site, fullPath: `/${org}/${site}${path}`, equivalentSites }),
    };
  }

  async function modelFor(site) {
    return (await config.modelFor(site)).model;
  }

  async function live(model, location, site, path, { withPublish = true, lastCopy = null } = {}) {
    const sourceRef = location.source ? sourcePage(model, site, path) : null;
    const sourceLocation = location.source ? model.locations.get(location.source) ?? null : null;
    const equivalentSites = equivalent(location, sourceRef);
    const target = await loadPage(site, path, equivalentSites);
    if (target.forbidden || target.failed) {
      return fail('backend-error', `Reading ${site}${path} failed with status ${target.failed ?? 403}`, { status: target.failed ?? 403 });
    }
    let source = null;
    let redacted = false;
    if (location.source) {
      if (!location.resolved) {
        redacted = true;
      } else if (sourceRef) {
        source = await loadPage(sourceRef.site, sourceRef.path, equivalentSites);
        redacted = Boolean(source.forbidden);
        if (source.failed) {
          return fail('backend-error', `Reading ${sourceRef.site}${sourceRef.path} failed with status ${source.failed}`, { status: source.failed });
        }
      } else {
        source = { exists: false };
      }
    }
    let publish = null;
    if (withPublish && target.exists) {
      const backend = await api.backend(site);
      const aem = await backend.aem.status({ site, path }).catch(() => ({ ok: false }));
      publish = {
        preview: aem.ok ? publishState(aem.preview, target.lastModified) : 'unknown',
        live: aem.ok ? publishState(aem.live, target.lastModified) : 'unknown',
      };
    }
    const job = jobs?.find?.({ site, path }) ?? null;
    const writable = target.actions ? target.actions.write : null;
    const computed = computeStatus({
      site,
      path,
      location,
      sourceRef,
      sourceLocation,
      target,
      source,
      redacted,
      job,
      publish,
      canWrite: writable,
      now: clock(),
      lastCopy,
    });
    return ok({
      status: computed, source, target, sourceRef, redacted,
    });
  }

  function unavailable(location, site, path, reasons, targetExists) {
    const base = computeStatus({
      site,
      path,
      location,
      sourceRef: null,
      sourceLocation: null,
      target: { exists: targetExists },
      redacted: true,
      now: clock(),
    });
    return {
      ...base,
      relationState: relationFor(location, targetExists),
      reasons,
      sync: 'unknown',
      actions: base.actions.map((action) => (action.action === 'copy' ? { ...action, reasons } : action)),
    };
  }

  async function guarded(site, location, path, run) {
    if (!location.valid) {
      const backend = await api.backend(site);
      const stat = await backend.source.stat({ site, path });
      return ok({ status: unavailable(location, site, path, ['config-invalid'], stat.exists) });
    }
    return run();
  }

  async function writeIndex(site, location, entries) {
    if (noIndexWrite.has(site) || !Object.keys(entries).length) return;
    const result = await indexStore.update(site, location, (index) => {
      Object.entries(entries).forEach(([path, entry]) => {
        index.status[path] = entry;
        delete index.pending[path];
      });
      return index;
    }).catch((error) => ({ ok: false, error }));
    if (!result.ok) {
      if ([401, 403].includes(result.status)) noIndexWrite.add(site);
      log('index-write-failed', { site, status: result.status });
    }
  }

  async function status(site, path) {
    const model = await modelFor(site);
    const location = findLocation(model, site, path);
    if (!location) return fail('config-invalid', `No location in ${site} contains ${path}.`);
    return guarded(site, location, path, async () => {
      const cached = await indexStore.read(site, location).catch(() => null);
      const lastCopy = cached?.index.status[path]?.lastCopy ?? null;
      const result = await live(model, location, site, path, { lastCopy });
      if (!result.ok) return result;
      await writeIndex(site, location, {
        [path]: entryFromStatus(result.status, {
          source: result.source, target: result.target, publishCheckedAt: clock(),
        }),
      });
      return ok({ status: result.status });
    }).then((result) => (result.ok ? ok(result.status) : result));
  }

  const readable = new Map();

  function sourceReadable(model, location) {
    if (!location.source || !location.resolved) return Promise.resolve(!location.source);
    if (!readable.has(location.id)) {
      const source = model.locations.get(location.source);
      readable.set(location.id, (async () => {
        const backend = await api.backend(source.site);
        const access = await backend.permissions({ site: source.site, path: source.path });
        return access.known === true && access.read === true;
      })().catch(() => false));
    }
    return readable.get(location.id);
  }

  function fromEntry(model, location, site, path, entry, stale, canReadSource) {
    const sourceRef = location.source ? sourcePage(model, site, path) : null;
    const redacted = Boolean(location.source) && !canReadSource;
    const writable = true;
    const reasons = redacted ? ['source-not-readable'] : [...(SYNC_REASONS[entry.sync] ?? [])];
    const exists = entry.relationState !== 'not-created';
    return {
      site,
      path,
      locationId: location.id,
      relationState: entry.relationState,
      sync: redacted && !['translating', 'pending-review'].includes(entry.sync) ? 'unknown' : entry.sync,
      customized: entry.customized ?? null,
      reasons,
      vendor: null,
      lastCopy: entry.lastCopy ?? null,
      publish: entry.publish ?? { preview: 'unknown', live: 'unknown' },
      source: redacted || !sourceRef ? null : { site: sourceRef.site, path: sourceRef.path },
      job: jobs?.find?.({ site, path }) ?? null,
      actions: actionsFor({
        location,
        relationState: entry.relationState,
        target: { exists },
        source: { exists: entry.sync !== 'source-missing' },
        redacted,
        writable,
        destructive: false,
      }),
      checkedAt: entry.checkedAt,
      stale,
    };
  }

  function placeholder(location, site, path, targetListed) {
    const relationState = relationFor(location, targetListed);
    return {
      site,
      path,
      locationId: location.id,
      relationState,
      sync: 'unknown',
      customized: null,
      reasons: [],
      vendor: null,
      lastCopy: null,
      publish: { preview: 'unknown', live: 'unknown' },
      source: null,
      job: null,
      actions: [],
      checkedAt: null,
      stale: true,
    };
  }

  async function listing(model, location, folder) {
    const { site } = location;
    const backend = await api.backend(site);
    const target = await backend.source.list({ site, path: folder });
    const sourceFolder = location.source ? sourcePage(model, site, folder) : null;
    let source = { ok: false, items: [] };
    if (sourceFolder) {
      const sourceBackend = await api.backend(sourceFolder.site);
      source = await sourceBackend.source.list({
        site: sourceFolder.site, path: sourceFolder.path,
      });
    }
    const pages = new Map();
    (target.items ?? []).filter(isPage).forEach((item) => {
      if (findLocation(model, site, item.path)?.id !== location.id) return;
      pages.set(item.path, { tgtLM: item.lastModified, srcLM: null, targetListed: true });
    });
    (source.items ?? []).filter(isPage).forEach((item) => {
      const mapped = targetPath(model, location, item.path);
      if (!mapped) return;
      const entry = pages.get(mapped) ?? { tgtLM: null, srcLM: null, targetListed: false };
      pages.set(mapped, { ...entry, srcLM: item.lastModified });
    });
    return { pages, ok: target.ok };
  }

  async function lastModifiedFor(model, location, paths) {
    const stats = await pool(paths, CONCURRENCY, async (path) => {
      const backend = await api.backend(location.site);
      const target = await backend.source.stat({ site: location.site, path });
      const sourceRef = location.source ? sourcePage(model, location.site, path) : null;
      let src = null;
      if (sourceRef) {
        const sourceBackend = await api.backend(sourceRef.site);
        const stat = await sourceBackend.source.stat({
          site: sourceRef.site, path: sourceRef.path,
        });
        src = stat.lastModified ?? null;
      }
      return [path, {
        tgtLM: target.exists ? target.lastModified : null, srcLM: src, targetListed: target.exists,
      }];
    });
    return new Map(stats);
  }

  const emit = (payload) => listeners.forEach((callback) => {
    try {
      callback(payload);
    } catch (error) {
      log('listener-failed', { message: error.message });
    }
  });

  async function refreshPaths(model, location, paths) {
    const entries = {};
    const items = [];
    await pool(paths, CONCURRENCY, async (path) => {
      const result = await live(model, location, location.site, path, { withPublish: true }).catch((error) => fail('backend-error', error.message));
      if (!result.ok) return;
      entries[path] = entryFromStatus(result.status, {
        source: result.source, target: result.target, publishCheckedAt: clock(),
      });
      items.push(result.status);
    });
    await writeIndex(location.site, location, entries);
    return items;
  }

  async function refreshPublish(model, location, paths, known, canReadSource) {
    const entries = {};
    const items = [];
    const backend = await api.backend(location.site);
    await pool(paths, CONCURRENCY, async (path) => {
      const aem = await backend.aem.status({ site: location.site, path })
        .catch(() => ({ ok: false }));
      if (!aem.ok) return;
      const publish = {
        preview: publishState(aem.preview, known[path].tgtLM),
        live: publishState(aem.live, known[path].tgtLM),
      };
      entries[path] = { ...known[path], publish, publishCheckedAt: clock() };
      const entry = entries[path];
      items.push(fromEntry(model, location, location.site, path, entry, false, canReadSource));
    });
    await writeIndex(location.site, location, entries);
    return items;
  }

  async function statusMany(locationId, { paths, folder, refresh = 'stale' } = {}) {
    const site = siteOf(locationId);
    const model = await modelFor(site);
    const location = model.locations.get(locationId);
    if (!location) return fail('config-invalid', `Unknown location ${locationId}.`);
    const stored = await indexStore.read(site, location)
      .catch(() => ({ ok: false, index: null, stale: true }));
    const cache = stored.index?.status ?? {};
    const known = stored.stale ? {} : cache;
    const found = paths
      ? await lastModifiedFor(model, location, paths)
      : (await listing(model, location, folder ?? location.path)).pages;
    const canReadSource = await sourceReadable(model, location);
    const staleSet = new Set();
    const items = [...found.entries()].map(([path, info]) => {
      const entry = known[path];
      const changed = !entry || second(entry.tgtLM) !== second(info.tgtLM)
        || second(entry.srcLM) !== second(info.srcLM);
      if (changed || refresh === 'all') staleSet.add(path);
      if (!entry) return placeholder(location, site, path, info.targetListed);
      return fromEntry(model, location, site, path, entry, changed, canReadSource);
    });
    const stalePaths = [...staleSet];
    const publishPaths = [...found.keys()].filter((path) => !staleSet.has(path) && known[path]
      && known[path].relationState !== 'not-created'
      && clock() - (known[path].publishCheckedAt ?? 0) > PUBLISH_TTL_MS);
    let done = Promise.resolve([]);
    if (refresh !== 'none' && (stalePaths.length || publishPaths.length)) {
      done = Promise.all([
        stalePaths.length ? refreshPaths(model, location, stalePaths) : [],
        publishPaths.length
          ? refreshPublish(model, location, publishPaths, known, canReadSource) : [],
      ]).then(([one, two]) => [...one, ...two])
        .then((fresh) => {
          emit({ locationId, items: fresh });
          return fresh;
        })
        .catch((error) => {
          log('refresh-failed', { message: error.message });
          return [];
        });
    }
    return ok({ items, stale: stalePaths.length, done });
  }

  async function recordApplied(model, location, applied) {
    const entries = {};
    await pool(applied, CONCURRENCY, async ({ path, lastCopy }) => {
      const result = await live(model, location, location.site, path, {
        withPublish: false, lastCopy,
      })
        .catch(() => null);
      if (!result?.ok) return;
      entries[path] = entryFromStatus(result.status, {
        source: result.source, target: result.target,
      });
    });
    await writeIndex(location.site, location, entries);
  }

  const onStatus = (callback) => {
    listeners.add(callback);
    return () => listeners.delete(callback);
  };

  return {
    status,
    statusMany,
    onStatus,
    indexStore,
    analyze,
    recordApplied,
    inspect: (model, location, site, path) => live(model, location, site, path, QUIET),
    clear: () => readable.clear(),
  };
}
