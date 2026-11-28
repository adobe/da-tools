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
import { LEASE_MS } from './store.js';

export const CALL_TIMEOUT_MS = 30000;
export const CONCURRENCY = 4;
export const RETRIES = 3;
export const DONE = ['done', 'up-to-date'];
export const FAILED = ['failed', 'forbidden', 'stale-plan', 'cancelled'];
export const OPEN = ['pending', 'running', 'translating'];
export const ACTIVE_BLOCKS = ['vendor-sign-in-required', 'secret-missing', 'secret-key-retired', 'job-in-flight'];
export const WAIT_CODES = ['rate-limited', 'unauthenticated', 'connector-unavailable'];
export const AMBIGUOUS_CODES = ['vendor-error', 'timeout'];
export const AMBIGUOUS_GATEWAY = ['vendor-unreachable', 'vendor-timeout'];
export const DEFAULT_RETRY_SECONDS = 60;

export function waitingOnParent(item, items) {
  const parent = item.parentKey ? items.get(item.parentKey) : null;
  if (item.reasons.some((reason) => ACTIVE_BLOCKS.includes(reason))) return true;
  if (!parent) return false;
  return OPEN.includes(parent.state) || parent.state === 'needs-review'
    || (parent.state === 'blocked' && waitingOnParent(parent, items));
}

export class LostLease extends Error {}

export const byKey = (job) => new Map(job.items.map((item) => [item.key, item]));

export const now = (ctx) => ctx.base.server + (ctx.deps.clock() - ctx.base.local);

export const fullPath = (org, site, path) => `/${org}/${site}${path}`;

export function createHelpers(deps) {
  const {
    api, clock, sleep, user, store, view,
  } = deps;
  const client = globalThis.crypto.randomUUID();

  const setItem = (ctx, item, state, reasons = []) => {
    item.state = state;
    item.reasons = reasons;
    item.updatedAt = clock();
    delete item.retryAt;
    ctx.changed = true;
  };

  const locked = (ctx, fn) => {
    const run = ctx.lock.then(fn);
    ctx.lock = run.catch(() => {});
    return run;
  };

  function publish(job, model) {
    job.items.forEach((item) => {
      const key = `${item.site}:${item.path}`;
      if (OPEN.includes(item.state)) {
        const entry = item.connectorRef === undefined ? null : job.connectorJobs[item.connectorRef];
        const lang = model.locations.get(item.locationId)?.language ?? null;
        view.set(key, {
          ref: { site: job.site, jobId: job.jobId },
          state: item.state === 'translating' ? 'translating' : 'pending',
          vendor: entry && lang ? (entry.status[lang] ?? null) : null,
        });
      } else {
        view.delete(key);
      }
    });
  }

  async function rawSave(ctx) {
    const result = await store.write(ctx.job, ctx.etag);
    if (!result.ok) {
      if (result.status === 412) throw new LostLease('The job changed under this client.');
      throw new Error(`Saving the job failed with status ${result.status}`);
    }
    ctx.etag = result.etag;
    if (result.date) ctx.base = { server: result.date, local: clock() };
    publish(ctx.job, ctx.model);
  }

  const save = (ctx) => locked(ctx, () => rawSave(ctx));

  const ensureLease = (ctx, needMs) => locked(ctx, async () => {
    if (!ctx.job.lease) return;
    if (ctx.job.lease.until - now(ctx) >= needMs) return;
    ctx.job.lease.until = now(ctx) + LEASE_MS;
    await rawSave(ctx);
  });

  async function backendCall(fn) {
    let last;
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      try {
        last = await fn();
        if (!(last.status >= 500)) return last;
      } catch (error) {
        last = { ok: false, status: 0, error };
      }
      if (attempt < RETRIES - 1) await sleep(500 * 2 ** attempt);
    }
    return last;
  }

  const creator = (ctx) => Boolean(user) && ctx.job.createdBy === user;

  function denied(ctx, item) {
    if (creator(ctx)) setItem(ctx, item, 'forbidden', ['forbidden-target']);
    else setItem(ctx, item, 'pending', ['advancer-forbidden']);
  }

  async function read(site, path) {
    const backend = await api.backend(site);
    return backendCall(() => backend.source.get({ site, path }));
  }

  function parentVerdict(item, items) {
    const parent = item.parentKey ? items.get(item.parentKey) : null;
    if (!parent) return { go: true };
    if (DONE.includes(parent.state)) return { go: true };
    if (parent.state === 'skipped') {
      return parent.reasons.includes('exists') ? { go: true } : { skip: parent.reasons };
    }
    if (parent.state === 'needs-review') return { block: [parent.key] };
    if (FAILED.includes(parent.state)) return { block: ['parent-failed'] };
    if (parent.state === 'blocked' && !parent.reasons.includes('parent-failed')) return { block: [parent.key] };
    if (parent.state === 'blocked') return { block: ['parent-failed'] };
    return { wait: true };
  }

  const ready = (ctx, item) => {
    if (item.state !== 'pending') return false;
    if (item.retryAt && item.retryAt > now(ctx)) return false;
    if (item.reasons.includes('needs-confirmation') && !ctx.confirmed.has(item.key)) return false;
    if (item.reasons.includes('advancer-forbidden') && !ctx.retryForbidden) return false;
    return parentVerdict(item, byKey(ctx.job)).go === true;
  };

  async function pool(ctx, list, fn) {
    let next = 0;
    const run = async () => {
      while (next < list.length && !ctx.out()) {
        const item = list[next];
        next += 1;
        await fn(item);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, run));
  }

  const confirmedFor = (ctx, item, etag) => ctx.confirmed.get(item.key) === etag
    || (ctx.job.confirmed ?? []).some((one) => one.key === item.key && one.targetEtag === etag);

  return {
    client,
    setItem,
    save,
    ensureLease,
    backendCall,
    creator,
    denied,
    read,
    parentVerdict,
    ready,
    pool,
    confirmedFor,
    publish,
  };
}
