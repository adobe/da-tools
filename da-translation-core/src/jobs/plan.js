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
import { fail, ok } from '../codes.js';
import { sha256 } from '../hashing.js';
import { routingFor } from '../translation-config.js';
import { LOCATIONS_FILE, siteOf } from '../paths.js';
import { findLocation, targetLocations, targetPath } from '../tree.js';
import { JOBS_DIR } from './store.js';

export const EXPECT_ORDER = [
  'up-to-date', 'create', 'update', 'conflicts-likely', 'skipped', 'blocked', 'forbidden',
];

export function evaluateItem({
  st, found, source, redacted, parentPending, conflictBehavior,
}) {
  const result = (expect, reasons = [], extra = {}) => ({
    expect, reasons, destructive: false, suspended: false, ...extra,
  });
  if (redacted && !parentPending) return result('forbidden', ['forbidden-source']);
  if (!parentPending && !source?.exists) return result('skipped', ['source-missing']);
  if (st.relationState === 'suspended') return result('skipped', ['target-suspended'], { suspended: true });
  if (conflictBehavior === 'create-only' && found.exists) return result('skipped', ['exists']);
  if (!parentPending && source?.analysis?.markers) return result('blocked', ['source-pending-review']);
  let expect = 'update';
  const reasons = [];
  if (!found.exists) expect = 'create';
  else if (found.analysis?.markers) {
    expect = 'conflicts-likely';
    reasons.push('pending-review');
  } else if (parentPending && st.relationState === 'independent') {
    expect = 'conflicts-likely';
  } else if (st.sync === 'current' && !parentPending) expect = 'up-to-date';
  else if (st.customized === true || ['no-baseline', 'unknown'].includes(st.sync)) {
    expect = 'conflicts-likely';
  }
  const destructive = conflictBehavior === 'overwrite' && found.exists
    && expect !== 'up-to-date' && st.customized !== false;
  return result(expect, reasons, { destructive });
}

export async function jobInFlight(indexStore, location, path, selfJobId = null) {
  const stored = await indexStore.read(location.site, location).catch(() => null);
  return (stored?.index.jobs ?? []).some((entry) => entry.ref.jobId !== selfJobId
    && entry.items?.includes(path));
}

const SETTLED_EXPECTS = ['skipped', 'forbidden', 'blocked', 'up-to-date'];

export async function replanItem(deps, {
  model, location, item, jobId, parentPending,
}) {
  const inspected = await deps.status.inspect(model, location, item.site, item.path);
  if (!inspected.ok) return null;
  let verdict = evaluateItem({
    st: inspected.status,
    found: inspected.target,
    source: inspected.source,
    redacted: inspected.redacted,
    parentPending,
    conflictBehavior: item.conflictBehavior,
  });
  if (!['skipped', 'forbidden', 'blocked'].includes(verdict.expect)
    && await jobInFlight(deps.indexStore, location, item.path, jobId)) {
    verdict = { expect: 'blocked', reasons: ['job-in-flight'], destructive: false };
  }
  return {
    expect: verdict.expect,
    reasons: ['skipped', 'forbidden', 'blocked'].includes(verdict.expect) ? verdict.reasons : [],
    destructive: verdict.destructive,
    state: SETTLED_EXPECTS.includes(verdict.expect) ? verdict.expect : null,
    target: { etag: inspected.target.etag ?? null, exists: inspected.target.exists },
    sourceEtag: inspected.source?.etag ?? null,
  };
}

const baseOf = (tag) => String(tag).split('-')[0].toLowerCase();

const stable = (value) => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
};

export async function planFingerprint(plan) {
  const items = [...plan.items].sort((a, b) => a.key.localeCompare(b.key)).map((item) => ({
    key: item.key,
    op: item.op,
    conflictBehavior: item.conflictBehavior,
    expect: item.expect,
    destructive: item.destructive,
    source: item.source?.etag ?? null,
    target: item.target?.etag ?? null,
  }));
  const snapshot = [...plan.snapshot].sort((a, b) => a.locationId.localeCompare(b.locationId));
  return sha256(stable({ items, snapshot }));
}

export async function currentETags(deps, row) {
  const { config } = deps;
  const read = async (site, path) => (await config.readSheet(site, path)).etag ?? null;
  const targetSite = siteOf(row.locationId);
  const translation = await config.effectiveTranslation(targetSite);
  return {
    target: await read(targetSite, LOCATIONS_FILE),
    source: row.source ? await read(siteOf(row.source), LOCATIONS_FILE) : null,
    translation: translation.ok
      ? (translation.etags.shared ?? translation.etags.own ?? null) : null,
  };
}

export default function createPlanner(deps) {
  const {
    api, config, status, indexStore, clock, user, gates,
  } = deps;

  async function expand(pages) {
    if (Array.isArray(pages)) {
      return pages.map(({ site, path }) => ({ site: site.toLowerCase(), path }));
    }
    const site = pages.site.toLowerCase();
    const backend = await api.backend(site);
    const found = [];
    const walk = async (folder) => {
      const listed = await backend.source.list({ site, path: folder });
      if (!listed.ok) return;
      await Promise.all(listed.items.map(async (item) => {
        if (item.name.startsWith('.')) return;
        if (item.isFolder) await walk(item.path);
        else if (item.name.endsWith('.html')) found.push({ site, path: item.path });
      }));
    };
    await walk(pages.folder === '/' ? '/' : pages.folder.replace(/\/$/, ''));
    return found.sort((a, b) => a.path.localeCompare(b.path));
  }

  async function plan(intent) {
    const closed = gates.orgGate();
    if (closed) return closed;
    if (intent?.action !== 'translate') {
      return fail('not-implemented', `The action ${intent?.action} is not implemented yet.`);
    }
    if (!intent.pages) return fail('config-invalid', 'The intent names no pages.');
    const cascade = intent.cascade !== false;
    const infos = new Map();
    const siteGates = new Map();
    const permissions = new Map();
    const indexes = new Map();
    const { model, partial } = await config.tree();
    const items = [];
    const seen = new Set();

    const info = (site) => {
      if (!infos.has(site)) {
        infos.set(site, (async () => ({
          read: await config.read(site),
          translation: await config.effectiveTranslation(site),
        }))());
      }
      return infos.get(site);
    };

    const gate = (site) => {
      if (!siteGates.has(site)) siteGates.set(site, gates.site(site));
      return siteGates.get(site);
    };

    const allowed = (site, path) => {
      const key = `${site}|${path}`;
      if (!permissions.has(key)) {
        permissions.set(key, (async () => (await api.backend(site)).permissions({ site, path }))());
      }
      return permissions.get(key);
    };

    const inFlight = async (location, path) => {
      if (!indexes.has(location.id)) {
        indexes.set(location.id, indexStore.read(location.site, location).catch(() => null));
      }
      const stored = await indexes.get(location.id);
      return (stored?.index.jobs ?? []).some((entry) => entry.items?.includes(path));
    };

    function chooseOp(target, source, direct) {
      if (direct) return target.modes.includes('translate') ? 'translate' : null;
      if (target.modes.includes('translate') && baseOf(source.language) !== baseOf(target.language)) {
        return 'translate';
      }
      return target.modes.includes('copy') ? 'copy' : null;
    }

    async function planItem({
      target, path, sourceRef, depth, parentKey, parentPending, blockedBy,
    }) {
      const { site } = target;
      const key = `${site}:${path}`;
      const sourceLocation = model.locations.get(target.source);
      const item = {
        key,
        site,
        path,
        locationId: target.id,
        depth,
        parentKey,
        source: { site: sourceRef.site, path: sourceRef.path, etag: null },
        target: { exists: false, etag: null, relationState: 'not-created' },
        op: chooseOp(target, sourceLocation, depth === 0) ?? 'none',
        conflictBehavior: intent.conflictBehavior ?? target.conflictBehaviors[0],
        expect: 'update',
        reasons: [],
        destructive: false,
      };
      const stop = (expect, ...reasons) => (
        { item: { ...item, expect, reasons }, suspended: false }
      );
      if (blockedBy) return stop('blocked', blockedBy);
      const blocked = await gate(site);
      if (blocked) throw blocked;
      if (item.op === 'none') return stop('skipped', 'mode-not-allowed');
      if (!target.conflictBehaviors.includes(item.conflictBehavior)) {
        return stop('blocked', 'conflict-behavior-not-allowed');
      }
      const siteInfo = await info(site);
      const current = siteInfo.read.ok
        ? siteInfo.read.locations.find((entry) => entry.id === target.id) : null;
      if (!current || !current.valid || (item.op === 'translate' && current.translateBlocked)) {
        return stop('blocked', 'config-invalid');
      }
      const write = await allowed(site, target.path);
      if (write.known && !write.write) return stop('forbidden', 'forbidden-target');
      const state = await allowed(site, JOBS_DIR);
      if (state.known && !state.write) return stop('forbidden', 'no-loc-write');

      const inspected = await status.inspect(model, target, site, path);
      if (!inspected.ok) {
        const code = inspected.error.details?.status === 403 ? 'forbidden-target' : 'backend-error';
        return stop(code === 'backend-error' ? 'blocked' : 'forbidden', code);
      }
      const {
        status: st, source, target: found, redacted,
      } = inspected;
      item.target = {
        exists: found.exists, etag: found.etag ?? null, relationState: st.relationState,
      };
      item.source.etag = source?.etag ?? null;
      const verdict = evaluateItem({
        st, found, source, redacted, parentPending, conflictBehavior: item.conflictBehavior,
      });
      if (!['skipped', 'forbidden', 'blocked'].includes(verdict.expect)
        && await inFlight(target, path)) {
        return stop('blocked', 'job-in-flight');
      }
      return {
        item: {
          ...item,
          expect: verdict.expect,
          reasons: verdict.reasons,
          destructive: verdict.destructive,
        },
        suspended: verdict.suspended,
      };
    }

    async function visit({
      sourceRef, sourceLocation, depth, parentKey, parentPending, blockedBy,
    }) {
      const targets = targetLocations(model, sourceLocation.id)
        .filter((target) => depth > 0 || !intent.targets || intent.targets.includes(target.id));
      await targets.reduce(async (previous, target) => {
        await previous;
        const path = targetPath(model, target, sourceRef.path);
        if (!path) return;
        const key = `${target.site}:${path}`;
        if (seen.has(key)) return;
        seen.add(key);
        const { item, suspended } = await planItem({
          target, path, sourceRef, depth, parentKey, parentPending, blockedBy,
        });
        items.push(item);
        if (!cascade || suspended) return;
        const child = { site: target.site, path };
        if (['blocked', 'forbidden'].includes(item.expect)) {
          await visit({
            sourceRef: child,
            sourceLocation: target,
            depth: depth + 1,
            parentKey: key,
            parentPending: false,
            blockedBy: key,
          });
        } else if (item.expect !== 'skipped' || item.target.exists) {
          await visit({
            sourceRef: child,
            sourceLocation: target,
            depth: depth + 1,
            parentKey: key,
            parentPending: ['create', 'update', 'conflicts-likely'].includes(item.expect),
            blockedBy: null,
          });
        }
      }, Promise.resolve());
    }

    try {
      const pages = await expand(intent.pages);
      await pages.reduce(async (previous, page) => {
        await previous;
        const location = findLocation(model, page.site, page.path);
        if (!location) return;
        await visit({
          sourceRef: page,
          sourceLocation: location,
          depth: 0,
          parentKey: null,
          parentPending: false,
          blockedBy: null,
        });
      }, Promise.resolve());
    } catch (error) {
      if (error?.ok === false) return error;
      throw error;
    }

    const snapshot = [];
    await Promise.all([...new Set(items.filter((item) => item.op !== 'none').map((item) => item.locationId))]
      .map(async (locationId) => {
        const location = model.locations.get(locationId);
        const first = items.find((item) => item.locationId === locationId);
        const translation = await config.effectiveTranslation(location.site);
        const route = translation.ok ? routingFor(translation.tables, location.language) : null;
        const row = {
          locationId,
          source: location.source,
          language: location.language,
          modes: location.modes,
          conflictBehavior: first.conflictBehavior,
          connector: first.op === 'translate' ? (route?.connector ?? null) : null,
          translationScope: translation.ok ? translation.scope : null,
          translationSite: translation.ok ? translation.configSite : null,
        };
        snapshot.push({ ...row, configETags: await currentETags(deps, row) });
      }));
    snapshot.sort((a, b) => a.locationId.localeCompare(b.locationId));
    const destructive = items.filter((item) => item.destructive);
    const byExpect = {};
    items.forEach((item) => { byExpect[item.expect] = (byExpect[item.expect] ?? 0) + 1; });
    const result = {
      id: globalThis.crypto.randomUUID(),
      createdAt: clock(),
      createdBy: user ?? null,
      intent,
      items,
      snapshot,
      summary: {
        byExpect,
        sites: [...new Set(items.map((item) => item.site))],
        languages: [...new Set(snapshot.map((row) => row.language))],
        partial: Boolean(partial),
      },
      confirm: {
        required: destructive.length > 0,
        message: destructive.length
          ? `${destructive.length} page${destructive.length === 1 ? '' : 's'} with local edits will be overwritten.`
          : '',
      },
    };
    result.fingerprint = await planFingerprint(result);
    return ok({ plan: result });
  }

  return { plan };
}
