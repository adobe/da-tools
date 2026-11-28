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
import { LOC_MARKERS } from '@adobe/da-merge';
import { fail, ok } from '../codes.js';
import { sanitizeTranslated } from '../dnt.js';
import {
  LEASE_MS, LEASE_MARGIN_MS, JOBS_DIR, isActive,
} from './store.js';
import { currentETags, evaluateItem, jobInFlight } from './plan.js';
import {
  ACTIVE_BLOCKS, LostLease, OPEN, byKey, createHelpers, now, waitingOnParent,
} from './helpers.js';
import createApply from './apply.js';
import createVendor from './vendor.js';
import createFollowUps, { followReady } from './followups.js';

export default function createRunner(base) {
  const deps = { ...base, sanitize: sanitizeTranslated };
  const {
    api, config, status, store, indexStore, clock, user, log, gates,
  } = deps;
  const h = createHelpers(deps);
  const apply = createApply(deps, h);
  const vendor = createVendor(deps, h);
  const followUps = createFollowUps(deps, h);

  function deriveState(ctx) {
    const { job } = ctx;
    const items = byKey(job);
    const open = job.items.filter((item) => OPEN.includes(item.state)
      || (item.state === 'blocked' && waitingOnParent(item, items)));
    const followPending = job.followUps.some((entry) => entry.state === 'pending');
    const runnable = job.items.some((item) => (item.state === 'pending'
      && (h.ready(ctx, item) || item.reasons.includes('advancer-forbidden')))
      || item.reasons.includes('needs-confirmation'));
    const submittable = job.items.some((item) => item.state === 'translating'
      && job.connectorJobs[item.connectorRef]?.submit === 'pending');
    if (!open.length && !followPending) {
      const bad = job.items.some((item) => ['failed', 'forbidden', 'stale-plan', 'cancelled', 'blocked']
        .includes(item.state));
      return bad ? 'done-with-issues' : 'done';
    }
    if (runnable || submittable || (followPending && followReady(ctx))) return 'paused';
    return 'waiting';
  }

  async function clearReviewed(ctx, items) {
    await Promise.all([...items.values()].filter((item) => item.state === 'needs-review').map(async (item) => {
      const page = await h.read(item.site, item.path);
      if (page.ok && !deps.merge.parse(page.text).querySelector(LOC_MARKERS)) h.setItem(ctx, item, 'done');
    }));
  }

  function settleChildren(ctx) {
    const items = byKey(ctx.job);
    let moved = false;
    ctx.job.items.forEach((item) => {
      const waiting = item.state === 'pending'
        || (item.state === 'blocked' && item.parentKey && items.has(item.parentKey));
      if (!waiting || item.reasons.includes('needs-confirmation')) return;
      const verdict = h.parentVerdict(item, items);
      const parentReasons = [item.parentKey, 'parent-failed'];
      if (verdict.skip) {
        h.setItem(ctx, item, 'skipped', verdict.skip);
        moved = true;
      } else if (verdict.block && (item.state === 'pending' || item.reasons[0] !== verdict.block[0])) {
        h.setItem(ctx, item, 'blocked', verdict.block);
        moved = true;
      } else if (verdict.go && item.state === 'blocked' && parentReasons.includes(item.reasons[0])) {
        h.setItem(ctx, item, 'pending');
        moved = true;
      }
    });
    return moved;
  }

  function unblock(ctx) {
    ctx.job.items.forEach((item) => {
      if (item.state !== 'blocked' || !item.reasons.some((reason) => ACTIVE_BLOCKS.includes(reason))) return;
      if (item.reasons.includes('job-in-flight')) return;
      const entry = item.connectorRef === undefined
        ? null : ctx.job.connectorJobs[item.connectorRef];
      h.setItem(ctx, item, entry?.submit === 'submitted' ? 'translating' : 'pending');
    });
  }

  async function recheckInFlight(ctx) {
    const held = ctx.job.items.filter((item) => item.state === 'blocked' && item.reasons.includes('job-in-flight'));
    await Promise.all(held.map(async (item) => {
      const location = ctx.model.locations.get(item.locationId);
      if (!location || await jobInFlight(indexStore, location, item.path, ctx.job.jobId)) return;
      const inspected = await status.inspect(ctx.model, location, item.site, item.path);
      if (!inspected.ok) return;
      const verdict = evaluateItem({
        st: inspected.status,
        found: inspected.target,
        source: inspected.source,
        redacted: inspected.redacted,
        parentPending: false,
        conflictBehavior: item.conflictBehavior,
      });
      item.expect = verdict.expect;
      item.destructive = verdict.destructive;
      item.target = { etag: inspected.target.etag ?? null, exists: inspected.target.exists };
      item.source.etag = inspected.source?.etag ?? null;
      const states = {
        skipped: 'skipped', forbidden: 'forbidden', blocked: 'blocked', 'up-to-date': 'up-to-date',
      };
      h.setItem(ctx, item, states[verdict.expect] ?? 'pending', ['skipped', 'forbidden', 'blocked'].includes(verdict.expect) ? verdict.reasons : []);
    }));
  }

  async function checkSnapshot(ctx) {
    const rows = ctx.job.snapshot;
    const open = ctx.job.items.filter((item) => ['pending', 'translating'].includes(item.state));
    if (!open.length) return;
    config.clear();
    const changed = [];
    await Promise.all(rows.map(async (row) => {
      const current = await currentETags(deps, row);
      if (JSON.stringify(current) !== JSON.stringify(row.configETags)) changed.push(row.locationId);
    }));
    if (!changed.length) return;
    ctx.model = (await config.modelFor(ctx.job.site)).model;
    const { site } = ctx.job;
    const loaded = await config.read(site);
    const translation = await config.effectiveTranslation(site);
    const fresh = new Map((loaded.locations ?? []).map((entry) => [entry.id, entry]));
    open.filter((item) => changed.includes(item.locationId)).forEach((item) => {
      const row = rows.find((one) => one.locationId === item.locationId);
      const location = fresh.get(item.locationId);
      const reason = (() => {
        if (!location || location.source !== row.source || location.language !== row.language) {
          return 'config-changed';
        }
        const mode = item.op === 'translate' ? 'translate' : 'copy';
        if (!location.modes.includes(mode)) return 'config-changed';
        if (!location.conflictBehaviors.includes(item.conflictBehavior)) return 'config-changed';
        if (!location.valid) return 'config-invalid';
        if (item.op === 'translate' && location.translateBlocked) return 'config-invalid';
        if (item.op === 'translate' && (!translation.ok || translation.scope !== row.translationScope
          || translation.configSite !== row.translationSite)) return 'config-changed';
        return null;
      })();
      if (reason) h.setItem(ctx, item, 'blocked', [reason]);
    });
  }

  async function syncIndex(job, model, applied = []) {
    const groups = new Map();
    job.items.forEach((item) => {
      groups.set(item.locationId, [...(groups.get(item.locationId) ?? []), item]);
    });
    const active = isActive(job);
    await Promise.all([...groups.entries()].map(async ([locationId, list]) => {
      const location = model.locations.get(locationId);
      if (!location) return;
      const unfinished = list.filter((item) => OPEN.includes(item.state)
        || item.state === 'blocked' || item.reasons.includes('needs-confirmation'));
      await indexStore.update(location.site, location, (index) => {
        index.jobs = index.jobs.filter((entry) => entry.ref.jobId !== job.jobId);
        if (active && unfinished.length) {
          index.jobs.push({
            ref: { site: job.site, jobId: job.jobId }, items: unfinished.map((item) => item.path),
          });
        }
        list.forEach((item) => {
          if (active && item.expect === 'create' && !item.target.exists && OPEN.includes(item.state)) {
            index.pending[item.path] = { job: { site: job.site, jobId: job.jobId } };
          } else delete index.pending[item.path];
        });
        return index;
      }).catch(() => null);
    }));
    const byLocation = new Map();
    applied.forEach((one) => {
      byLocation.set(one.location.id, [...(byLocation.get(one.location.id) ?? []), one]);
    });
    await Promise.all([...byLocation.values()]
      .map((list) => status.recordApplied(model, list[0].location, list)));
  }

  async function register(job) {
    const { model } = await config.modelFor(job.site);
    await syncIndex(job, model);
  }

  async function advance(ref, { budgetMs, confirmDestructive = [] } = {}) {
    const loaded = await store.read(ref);
    if (!loaded.ok) {
      return loaded.status === 404
        ? fail('config-invalid', `The job ${ref.jobId} does not exist.`)
        : fail('backend-error', `Reading the job failed with status ${loaded.status}`, { status: loaded.status });
    }
    const { job } = loaded;
    if (!isActive(job)) return ok({ job, etag: loaded.etag });
    const refused = await gates.check([job.site]);
    if (refused) return refused;
    const backend = await api.backend(job.site);
    const access = await backend.permissions({ site: job.site, path: JOBS_DIR });
    if (access.known && !access.write) return fail('no-loc-write', 'No write access to .da/loc/ in this site.');
    const { lease } = job;
    if (lease && lease.by?.client !== h.client) {
      const left = lease.until - loaded.now;
      if (left > 0 && left <= LEASE_MS + LEASE_MARGIN_MS) {
        return ok({ job, etag: loaded.etag, leased: true });
      }
    }
    config.clear();
    const { model } = await config.modelFor(job.site);
    const ctx = {
      deps,
      job,
      etag: loaded.etag,
      base: { server: loaded.now, local: clock() },
      model,
      applied: [],
      polled: new Set(),
      lock: Promise.resolve(),
      changed: false,
      confirmed: new Map(confirmDestructive.map(({ key, targetEtag }) => [key, targetEtag])),
      deadline: budgetMs === undefined ? Infinity : clock() + budgetMs,
      out: () => clock() >= ctx.deadline,
      optionsFor: () => ({}),
    };
    const translation = await config.effectiveTranslation(job.site);
    const rows = translation.ok ? translation.tables.options : [];
    ctx.optionsFor = (connector) => Object.fromEntries(rows
      .filter((row) => row.connector === connector).map((row) => [row.key, row.value]));
    job.lease = { by: { client: h.client, user: user ?? null }, until: now(ctx) + LEASE_MS };
    job.state = 'running';
    try {
      await h.save(ctx);
      await checkSnapshot(ctx);
      unblock(ctx);
      await recheckInFlight(ctx);
      await vendor.recoverPending(ctx);
      for (let pass = 0; pass < 100 && !ctx.out(); pass += 1) {
        await clearReviewed(ctx, byKey(job));
        let progress = settleChildren(ctx);
        progress = (await apply.runCopies(ctx)) || progress;
        progress = (await vendor.submitTranslations(ctx)) || progress;
        progress = (await vendor.pollTranslations(ctx, apply.applyItem)) || progress;
        progress = (await followUps.createFollowUps(ctx)) || progress;
        if (!progress) break;
      }
      job.state = deriveState(ctx);
      job.lease = null;
      await h.save(ctx);
      await syncIndex(job, ctx.model, ctx.applied);
    } catch (error) {
      if (error instanceof LostLease) {
        const latest = await store.read(ref);
        return latest.ok
          ? ok({ job: latest.job, etag: latest.etag, leased: true })
          : fail('backend-error', error.message);
      }
      log('advance-failed', { message: error.message });
      try {
        job.lease = null;
        job.state = deriveState(ctx);
        await h.save(ctx);
      } catch {
        return fail('backend-error', error.message);
      }
      return fail('backend-error', error.message);
    }
    return ok({ job, etag: ctx.etag });
  }

  return {
    advance, register, client: h.client,
  };
}
