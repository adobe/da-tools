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
import { siteOf } from '../paths.js';
import createPlanner, { planFingerprint, currentETags, replanItem } from './plan.js';
import { byKey, parentVerdict } from './helpers.js';
import createRunner from './runner.js';
import createJobStore, { ACTIVE_STATES, JOBS_DIR, isActive } from './store.js';

const RETRYABLE = ['failed', 'stale-plan'];
const RETRY_BLOCKS = [
  'config-changed', 'config-invalid', 'parent-failed', 'job-in-flight', 'vendor-sign-in-required',
  'secret-missing', 'secret-key-retired', 'connector-unavailable', 'connector-disabled',
  'connector-not-allowed', 'secret-invalid', 'scope-invalid', 'translation-config-unreadable',
  'translation-config-invalid',
];
const randomId = () => globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 10);

export default function createJobs(base) {
  const { clock, user, gates } = base;
  const store = createJobStore({ api: base.api, clock });
  const view = base.view ?? new Map();
  const deps = {
    ...base, store, view, sleep: base.sleep, user,
  };
  const planner = createPlanner(deps);
  const runner = createRunner(deps);

  const refOf = (job) => ({ site: job.site, jobId: job.jobId });

  function partition(plan) {
    const items = new Map(plan.items.map((item) => [item.key, item]));
    const top = (item) => {
      let current = item;
      while (current.parentKey && items.get(current.parentKey)?.site === current.site) {
        current = items.get(current.parentKey);
      }
      return current;
    };
    const groups = new Map();
    plan.items.forEach((item) => {
      const head = top(item);
      groups.set(head.key, [...(groups.get(head.key) ?? []), item]);
    });
    const starts = new Map();
    const follow = [];
    groups.forEach((members, headKey) => {
      const head = items.get(headKey);
      if (!head.parentKey) starts.set(head.site, [...(starts.get(head.site) ?? []), ...members]);
      else follow.push({ head, list: members });
    });
    return { starts, follow, top, items };
  }

  const initial = (item) => {
    if (item.expect === 'skipped') return 'skipped';
    if (item.expect === 'forbidden') return 'forbidden';
    if (item.expect === 'blocked') return 'blocked';
    if (item.expect === 'up-to-date') return 'up-to-date';
    return 'pending';
  };

  const toJobItem = (item) => ({
    key: item.key,
    site: item.site,
    path: item.path,
    locationId: item.locationId,
    depth: item.depth,
    kind: 'page',
    pages: [],
    parentKey: item.parentKey,
    op: item.op,
    conflictBehavior: item.conflictBehavior,
    expect: item.expect,
    destructive: item.destructive,
    state: initial(item),
    reasons: item.expect === 'up-to-date' || item.expect === 'create' || item.expect === 'update'
      || item.expect === 'conflicts-likely' ? [] : item.reasons,
    source: item.source,
    target: { etag: item.target.etag, exists: item.target.exists },
    report: null,
    updatedAt: clock(),
  });

  async function execute(plan, options = {}) {
    if ((await planFingerprint(plan)) !== plan.fingerprint) {
      return fail('stale-plan', 'The plan does not match its fingerprint.');
    }
    const refused = await gates.check(plan.items.map((item) => item.site));
    if (refused) return refused;
    const destructive = plan.items.filter((item) => item.destructive);
    if (destructive.length && !options.confirm) {
      const noun = destructive.length === 1 ? 'page' : 'pages';
      return fail('needs-confirmation', `${destructive.length} ${noun} with local edits will be overwritten.`);
    }
    const drift = await Promise.all(plan.snapshot.map(async (row) => {
      const current = await currentETags(deps, row);
      return JSON.stringify(current) !== JSON.stringify(row.configETags);
    }));
    const moved = drift.some(Boolean);
    if (moved) return fail('stale-plan', 'The config changed since the plan was made.');
    const { starts, follow, top, items } = partition(plan);
    const groupId = globalThis.crypto.randomUUID();
    const records = new Map();
    const title = plan.intent.title ?? `Translate ${plan.items.length} page${plan.items.length === 1 ? '' : 's'}`;
    starts.forEach((members, site) => {
      records.set(site, {
        version: 1,
        jobId: `${clock().toString(36)}-${randomId()}`,
        site,
        groupId,
        parent: null,
        title,
        action: plan.intent.action,
        createdAt: clock(),
        createdBy: user ?? null,
        state: 'paused',
        lease: null,
        archivedAt: null,
        intent: plan.intent,
        confirmed: options.confirm
          ? members.filter((item) => item.destructive && item.target.etag)
            .map((item) => ({ key: item.key, targetEtag: item.target.etag }))
          : [],
        snapshot: plan.snapshot
          .filter((row) => members.some((item) => item.locationId === row.locationId)),
        items: members.map(toJobItem),
        connectorJobs: [],
        followUps: [],
      });
    });
    const owner = (item) => {
      const head = top(item);
      if (!head.parentKey) return head.site;
      return owner(items.get(head.parentKey));
    };
    const unplaced = [];
    follow.forEach(({ head, list: members }) => {
      const record = records.get(owner(head));
      if (!record) {
        unplaced.push(head.site);
        return;
      }
      const row = plan.snapshot.find((one) => one.locationId === head.locationId);
      record.followUps.push({
        site: head.site,
        jobId: `${record.jobId}-${head.site}`,
        state: 'pending',
        configETags: row?.configETags ?? {},
        items: members.map((item) => ({
          key: item.key,
          path: item.path,
          locationId: item.locationId,
          depth: item.depth,
          parentKey: item.parentKey,
          op: item.op,
          conflictBehavior: item.conflictBehavior,
          expect: item.expect,
          destructive: item.destructive,
          targetEtag: item.target.etag,
        })),
      });
      record.snapshot.push(...plan.snapshot.filter((one) => one.locationId === head.locationId
        && !record.snapshot.some((had) => had.locationId === one.locationId)));
    });
    const created = [];
    const notStarted = [...unplaced];
    await Promise.all([...records.values()].map(async (record) => {
      const written = await store.write(record, null);
      if (written.ok) created.push(record);
      else notStarted.push(record.site);
    }));
    const finished = [];
    await Promise.all(created.map((record) => runner.register(record)));
    await created.reduce(async (previous, record) => {
      await previous;
      const result = await runner.advance(refOf(record), { budgetMs: options.budgetMs });
      options.onProgress?.({ job: result.ok ? result.job : record });
      finished.push(result.ok ? result.job : record);
    }, Promise.resolve());
    return ok({ groupId, jobs: finished, notStarted });
  }

  async function get(ref) {
    const loaded = await store.read(ref);
    if (!loaded.ok) {
      return loaded.status === 404
        ? fail('config-invalid', `The job ${ref.jobId} does not exist.`)
        : fail('backend-error', `Reading the job failed with status ${loaded.status}`, { status: loaded.status });
    }
    return ok({ job: loaded.job, etag: loaded.etag });
  }

  const summary = (job) => ({
    ref: refOf(job),
    site: job.site,
    jobId: job.jobId,
    groupId: job.groupId,
    parent: job.parent,
    title: job.title,
    action: job.action,
    state: job.state,
    createdAt: job.createdAt,
    createdBy: job.createdBy,
    archivedAt: job.archivedAt,
    counts: job.items.reduce((acc, item) => (
      { ...acc, [item.state]: (acc[item.state] ?? 0) + 1 }
    ), {}),
  });

  async function list(site, { active, archived } = {}) {
    const name = site.toLowerCase();
    const ids = await store.list(name);
    if (!ids.ok) return fail('backend-error', `Listing the jobs failed with status ${ids.status}`, { status: ids.status });
    const jobs = (await Promise.all(ids.ids.map((jobId) => store.read({ site: name, jobId }))))
      .filter((loaded) => loaded.ok).map((loaded) => summary(loaded.job))
      .filter((entry) => (active === undefined || ACTIVE_STATES.includes(entry.state) === active)
        && Boolean(entry.archivedAt) === Boolean(archived))
      .sort((a, b) => b.createdAt - a.createdAt);
    return ok({ jobs });
  }

  async function mutate(ref, change) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const loaded = await store.read(ref);
      if (!loaded.ok) return fail('config-invalid', `The job ${ref.jobId} does not exist.`);
      const outcome = await change(loaded.job);
      if (outcome?.error) return outcome.error;
      const written = await store.write(loaded.job, loaded.etag);
      if (written.ok) return ok({ job: loaded.job, etag: written.etag });
      if (written.status !== 412) return fail('backend-error', `Saving the job failed with status ${written.status}`);
    }
    return fail('config-conflict', 'The job keeps changing.');
  }

  async function cancel(ref) {
    const first = await get(ref);
    if (!first.ok) return first;
    if (base.connectors) {
      const { model } = await base.config.modelFor(ref.site);
      const translation = await base.config.effectiveTranslation(ref.site);
      const rows = translation.ok ? translation.tables.options : [];
      const optionsFor = (connector) => Object.fromEntries(rows
        .filter((row) => row.connector === connector).map((row) => [row.key, row.value]));
      await Promise.all(first.job.connectorJobs.map(async (entry, index) => {
        const members = first.job.items.filter((item) => item.connectorRef === index && item.state === 'translating');
        if (entry.submit !== 'submitted' || !members.length) return;
        const locations = [...new Set(members
          .map((item) => model.locations.get(item.locationId)?.path).filter(Boolean))];
        if (!locations.length) return;
        await base.connectors.call({
          connector: entry.connector,
          method: 'cancel',
          input: { options: optionsFor(entry.connector), state: entry.state },
          scope: { site: ref.site, locations },
        }).catch(() => null);
      }));
    }
    return mutate(ref, (job) => {
      job.items.forEach((item) => {
        if (['pending', 'translating', 'running', 'blocked'].includes(item.state)) {
          item.state = 'cancelled';
          item.reasons = ['cancelled'];
        }
      });
      job.followUps.forEach((entry) => { if (entry.state === 'pending') entry.state = 'cancelled'; });
      job.state = 'cancelled';
      job.lease = null;
    });
  }

  async function replanStale(job, keys) {
    const stale = job.items.filter((item) => item.state === 'stale-plan'
      && (!keys || keys.includes(item.key)));
    if (!stale.length) return new Map();
    base.config.clear();
    const { model } = await base.config.modelFor(job.site);
    const all = byKey(job);
    const planned = await Promise.all(stale.map(async (item) => {
      const location = model.locations.get(item.locationId);
      if (!location) return null;
      const result = await replanItem(deps, {
        model,
        location,
        item,
        jobId: job.jobId,
        parentPending: parentVerdict(item, all).go !== true,
      });
      return result && [item.key, result];
    }));
    return new Map(planned.filter(Boolean));
  }

  async function retry(ref, { items } = {}) {
    const first = await get(ref);
    if (!first.ok) return first;
    const replanned = await replanStale(first.job, items);
    return mutate(ref, (job) => {
      if (job.state === 'cancelled') return { error: fail('cancelled', 'A cancelled job can\'t be retried.') };
      job.items.forEach((item) => {
        const selected = !items || items.includes(item.key);
        const retryable = RETRYABLE.includes(item.state)
          || (item.state === 'blocked' && RETRY_BLOCKS.some((code) => item.reasons.includes(code)));
        if (!selected || !retryable) return;
        const entry = item.connectorRef === undefined ? null : job.connectorJobs[item.connectorRef];
        const planned = replanned.get(item.key);
        if (planned) {
          item.expect = planned.expect;
          item.destructive = planned.destructive;
          item.target = planned.target;
          item.source.etag = planned.sourceEtag;
          if (planned.state) {
            item.state = planned.state;
            item.reasons = planned.reasons;
            return;
          }
        }
        const unresolved = ['pending', 'uncertain'].includes(entry?.submit);
        const resubmit = !unresolved && (!entry || entry.submit !== 'submitted' || item.vendorFailed
          || item.reasons.includes('not-found'));
        delete item.vendorFailed;
        delete item.submitAttempts;
        if (entry?.submit === 'uncertain') {
          item.state = 'translating';
          item.reasons = ['submission-uncertain'];
          return;
        }
        if (entry?.submit === 'pending') {
          item.state = 'pending';
        } else if (!resubmit) {
          item.state = 'translating';
        } else {
          delete item.connectorRef;
          item.state = 'pending';
        }
        item.reasons = [];
      });
      job.state = 'paused';
      return null;
    });
  }

  const archive = (ref, flag = true) => mutate(ref, (job) => {
    job.archivedAt = flag ? clock() : null;
  });

  async function resolveSubmission(ref, index, choice) {
    return mutate(ref, (job) => {
      const entry = job.connectorJobs[index];
      if (!entry || entry.submit !== 'uncertain') return { error: fail('config-invalid', 'The submission is not uncertain.') };
      const members = job.items.filter((item) => item.connectorRef === index);
      entry.submit = 'abandoned';
      members.forEach((item) => {
        if (choice === 'resubmit') {
          delete item.connectorRef;
          delete item.submitAttempts;
          item.state = 'pending';
          item.reasons = [];
        } else {
          item.state = 'failed';
          item.reasons = ['submission-uncertain'];
        }
      });
      job.state = choice === 'resubmit' ? 'paused' : job.state;
      return null;
    });
  }

  async function needsAction({ site, location } = {}) {
    const { model } = await base.config.tree(site?.toLowerCase());
    const groups = Object.fromEntries(['needsUpdate', 'needsReview', 'notCopied', 'waitingOnVendor',
      'failedOrBlocked', 'notPublished', 'config'].map((id) => [id, { id, count: 0, byLocation: {} }]));
    const bump = (id, locationId, by = 1) => {
      groups[id].count += by;
      groups[id].byLocation[locationId] = (groups[id].byLocation[locationId] ?? 0) + by;
    };
    let asOf = null;
    const targets = [...model.locations.values()].filter((entry) => entry.source && entry.valid
      && (!site || entry.site === site.toLowerCase()) && (!location || entry.id === location));
    const sites = new Set();
    await Promise.all(targets.map(async (target) => {
      const backend = await base.api.backend(target.site);
      const access = await backend.permissions({ site: target.site, path: target.path });
      if (access.known && !access.write) return;
      const stored = await base.indexStore.read(target.site, target);
      Object.values(stored.stale ? {} : stored.index.status).forEach((entry) => {
        asOf = asOf === null ? entry.checkedAt : Math.min(asOf, entry.checkedAt);
      });
      Object.entries(stored.stale ? {} : stored.index.status).forEach(([, entry]) => {
        if (entry.sync === 'behind') bump('needsUpdate', target.id);
        if (entry.sync === 'pending-review') bump('needsReview', target.id);
        if (entry.relationState === 'not-created') bump('notCopied', target.id);
        if (['behind', 'none'].some((value) => entry.publish?.preview === value || entry.publish?.live === value)
          && entry.relationState !== 'not-created' && (entry.publish.preview === 'behind' || entry.publish.live === 'behind')) {
          bump('notPublished', target.id);
        }
      });
      await Promise.all((stored.index.jobs ?? []).map(async (entry) => {
        const loaded = await store.read(entry.ref);
        if (!loaded.ok) return;
        loaded.job.items.filter((item) => item.locationId === target.id).forEach((item) => {
          if (['failed', 'blocked', 'forbidden', 'stale-plan'].includes(item.state)
            || item.reasons.includes('needs-confirmation') || item.reasons.includes('submission-uncertain')) {
            bump('failedOrBlocked', target.id);
          }
          const vendor = item.connectorRef === undefined
            ? null : loaded.job.connectorJobs[item.connectorRef];
          const lang = target.language;
          if (item.state === 'translating' && vendor?.status[lang]?.status === 'awaiting-authorization') {
            bump('waitingOnVendor', target.id);
          }
        });
      }));
      sites.add(target.site);
    }));
    await Promise.all([...sites].map(async (name) => {
      const read = await base.config.read(name);
      if (!read.ok) return;
      read.issues.filter((entry) => entry.level === 'error' || entry.code === 'secret-key-deprecated')
        .forEach((entry) => bump('config', entry.locationId ?? name));
    }));
    return ok({ asOf, groups: Object.values(groups) });
  }

  async function advance(ref, options) {
    return runner.advance(ref, options);
  }

  return {
    plan: planner.plan,
    execute,
    needsAction,
    jobs: {
      list, get, advance, retry, cancel, archive, resolveSubmission,
    },
    view,
    JOBS_DIR,
    isActive,
    siteOf,
  };
}
