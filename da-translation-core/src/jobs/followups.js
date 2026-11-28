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
  DONE, OPEN, byKey, waitingOnParent,
} from './helpers.js';
import { currentETags } from './plan.js';
import { JOBS_DIR } from './store.js';

const followParents = (entry, items) => entry.items
  .map((one) => items.get(one.parentKey)).filter(Boolean);

const parentSettled = (parent, items) => !OPEN.includes(parent.state)
  && parent.state !== 'needs-review' && !(parent.state === 'blocked' && waitingOnParent(parent, items));

export function followReady(ctx) {
  const items = byKey(ctx.job);
  return ctx.job.followUps.some((entry) => {
    const parents = followParents(entry, items);
    return entry.state === 'pending' && parents.length && parents.every((one) => parentSettled(one, items));
  });
}

export default function createFollowUps(deps, h) {
  const { api, store, clock } = deps;

  async function carriedItems(ctx, entry, items) {
    return entry.items.map((one) => {
      const parent = items.get(one.parentKey);
      const good = parent && (DONE.includes(parent.state)
        || (parent.state === 'skipped' && parent.reasons.includes('exists')));
      return {
        key: `${entry.site}:${one.path}`,
        site: entry.site,
        path: one.path,
        locationId: one.locationId,
        depth: one.depth,
        kind: 'page',
        pages: [],
        parentKey: one.parentKey,
        op: one.op,
        conflictBehavior: one.conflictBehavior,
        expect: one.expect,
        destructive: one.destructive,
        state: good || !parent ? 'pending' : 'skipped',
        reasons: good || !parent ? [] : ['parent-failed'],
        source: { site: parent?.site ?? ctx.job.site, path: parent?.path ?? one.path, etag: null },
        target: { etag: one.targetEtag ?? null },
        report: null,
        updatedAt: clock(),
      };
    });
  }

  async function create(ctx) {
    const items = byKey(ctx.job);
    let progress = false;
    await ctx.job.followUps.reduce(async (previous, entry) => {
      await previous;
      const parents = followParents(entry, items);
      if (entry.state !== 'pending' || !parents.length) return;
      if (!parents.every((parent) => parentSettled(parent, items))) return;
      const backend = await api.backend(entry.site);
      const access = await backend.permissions({ site: entry.site, path: JOBS_DIR });
      if (access.known && !access.write) {
        entry.reasons = ['advancer-forbidden'];
        progress = true;
        return;
      }
      delete entry.reasons;
      const carried = await carriedItems(ctx, entry, items);
      const carriedKeys = new Set(carried.map((one) => one.key));
      const adopted = ctx.job.followUps.filter((other) => other !== entry && other.state === 'pending'
        && other.items.some((one) => carriedKeys.has(one.parentKey)));
      const first = entry.items[0]?.locationId;
      const probe = {
        locationId: first, source: ctx.job.snapshot.find((one) => one.locationId === first)?.source,
      };
      const current = await currentETags(deps, probe);
      const changed = JSON.stringify(entry.configETags) !== JSON.stringify(current);
      let confirmed = entry.items.filter((one) => one.destructive && one.targetEtag)
        .map((one) => ({ key: `${entry.site}:${one.path}`, targetEtag: one.targetEtag }));
      if (changed) {
        confirmed = [];
        carried.forEach((one) => {
          one.state = 'pending';
          one.reasons = ['needs-confirmation', 'config-changed'];
        });
      }
      const record = {
        version: 1,
        jobId: `${ctx.job.jobId}-${entry.site}`,
        site: entry.site,
        groupId: ctx.job.groupId,
        parent: { site: ctx.job.site, jobId: ctx.job.jobId },
        title: ctx.job.title,
        action: ctx.job.action,
        createdAt: clock(),
        createdBy: ctx.job.createdBy,
        state: 'paused',
        lease: null,
        archivedAt: null,
        intent: ctx.job.intent,
        confirmed,
        snapshot: ctx.job.snapshot
          .filter((row) => carried.some((one) => one.locationId === row.locationId)),
        items: carried,
        connectorJobs: [],
        followUps: adopted.map((other) => ({ ...other })),
      };
      const written = await store.write(record, null);
      if (!written.ok && written.status !== 412) return;
      entry.state = 'created';
      adopted.forEach((other) => { other.state = 'created'; });
      progress = true;
    }, Promise.resolve());
    if (progress) await h.save(ctx);
    return progress;
  }

  return { createFollowUps: create };
}
