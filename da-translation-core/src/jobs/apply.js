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
import { LOC_MARKERS, withMetadataRow } from '@adobe/da-merge';
import { SUSPENDED_KEY } from '../hashing.js';
import { recordsSource } from '../status-compute.js';
import { findLocation, sourcePage } from '../tree.js';
import { EXPECT_ORDER, evaluateItem } from './plan.js';
import { fullPath } from './helpers.js';

const EXPECT_STATE = { forbidden: 'forbidden', blocked: 'blocked', skipped: 'skipped' };

export function relationship(ctx, item) {
  const location = ctx.model.locations.get(item.locationId);
  const found = location && findLocation(ctx.model, item.site, item.path);
  if (!location || found?.id !== location.id) return { reason: 'config-changed' };
  if (!location.valid) return { reason: 'config-invalid' };
  if (item.op === 'translate' && location.translateBlocked) return { reason: 'config-invalid' };
  const mode = item.op === 'translate' ? 'translate' : 'copy';
  if (!location.modes.includes(mode) && !(mode === 'copy' && location.modes.includes('translate'))) {
    return { reason: 'config-changed' };
  }
  if (!location.conflictBehaviors.includes(item.conflictBehavior)) return { reason: 'config-changed' };
  const sourceRef = sourcePage(ctx.model, item.site, item.path);
  if (!sourceRef) return { reason: 'config-changed' };
  return { location, sourceRef };
}

export default function createApply(deps, h) {
  const {
    org, api, status, merge, clock, user, sanitize,
  } = deps;

  const withoutSuspension = (html) => (html.toLowerCase().includes(SUSPENDED_KEY)
    ? withMetadataRow(merge.parse(html), { key: SUSPENDED_KEY, value: null }) : html);

  async function recheck(ctx, item, location, translated, revision) {
    const inspected = await status.inspect(ctx.model, location, item.site, item.path);
    if (!inspected.ok) {
      const refused = inspected.error.details?.status === 403;
      return {
        state: refused ? 'forbidden' : 'failed', reasons: [refused ? 'forbidden-target' : 'backend-error'],
      };
    }
    const { target, source, status: st } = inspected;
    const verdict = evaluateItem({
      st: inspected.status,
      found: inspected.target,
      source: inspected.source,
      redacted: inspected.redacted,
      parentPending: translated,
      conflictBehavior: item.conflictBehavior,
    });
    if (item.conflictBehavior === 'overwrite' && target.exists && st.customized !== false) {
      verdict.destructive = true;
    }
    if (!verdict.destructive && target.exists && target.etag !== item.target.etag && recordsSource({
      translate: translated, source, target, revision,
    })) return { landed: true };
    if (translated) {
      if (verdict.suspended) return { state: 'skipped', reasons: verdict.reasons };
      if (item.expect === 'create' && inspected.target.exists) {
        return { state: 'stale-plan', reasons: ['stale-plan'] };
      }
      return { verdict };
    }
    const mapped = EXPECT_STATE[verdict.expect];
    if (mapped) return { state: mapped, reasons: verdict.reasons };
    if (item.destructive && verdict.destructive && !h.confirmedFor(ctx, item, target.etag)) {
      return { verdict };
    }
    if (EXPECT_ORDER.indexOf(verdict.expect) > EXPECT_ORDER.indexOf(item.expect)) {
      return { state: 'stale-plan', reasons: ['stale-plan'] };
    }
    return { verdict };
  }

  function recordApplied(ctx, item, location) {
    h.setItem(ctx, item, item.report.needsReview > 0 ? 'needs-review' : 'done');
    ctx.applied.push({
      location,
      path: item.path,
      lastCopy: {
        at: clock(),
        by: user ?? null,
        jobRef: { site: ctx.job.site, jobId: ctx.job.jobId },
        counts: item.report,
      },
    });
  }

  async function adoptLanded(ctx, item, location) {
    const page = await h.read(item.site, item.path);
    if (!page.ok) return h.setItem(ctx, item, 'failed', ['backend-error']);
    const open = merge.parse(page.text).querySelector(LOC_MARKERS)
      ? merge.diffSummary(page.text).groups.length || 1 : 0;
    item.report = { applied: 0, keptLocal: 0, needsReview: open };
    item.target = { etag: page.etag ?? null, exists: true };
    return recordApplied(ctx, item, location);
  }

  async function applyItem(ctx, item, options = {}, attempt = 0) {
    const { html = null, revision = null } = options;
    const rel = relationship(ctx, item);
    if (rel.reason) {
      return h.setItem(ctx, item, 'blocked', [rel.reason]);
    }
    const { location, sourceRef } = rel;
    const backend = await api.backend(item.site);
    const translated = html !== null;
    {
      const target = await h.read(item.site, item.path);
      if ([401, 403].includes(target.status)) return h.denied(ctx, item);
      if (!target.ok && target.status !== 404) return h.setItem(ctx, item, 'failed', ['backend-error']);
      const page = await h.read(sourceRef.site, sourceRef.path);
      let source = html;
      if (!translated) {
        if (page.status === 404) return h.setItem(ctx, item, 'skipped', ['source-missing']);
        if ([401, 403].includes(page.status)) return h.denied(ctx, item);
        if (!page.ok) return h.setItem(ctx, item, 'failed', ['backend-error']);
        source = page.text;
        item.source.etag = page.etag ?? item.source.etag;
      } else {
        source = sanitize({ merge, html, sourceHtml: page.ok ? page.text : null });
      }
      if (item.expect !== 'create' && !target.exists) return h.setItem(ctx, item, 'stale-plan', ['stale-plan']);
      const checked = await recheck(ctx, item, location, translated, revision);
      if (checked.landed) return adoptLanded(ctx, item, location);
      if (checked.state) return h.setItem(ctx, item, checked.state, checked.reasons);
      const { verdict } = checked;
      if (verdict.destructive && !h.confirmedFor(ctx, item, target.etag)) {
        item.destructive = true;
        return h.setItem(ctx, item, translated ? 'translating' : 'pending', ['needs-confirmation']);
      }
      item.destructive = verdict.destructive;
      const applied = await merge.applyCopy({
        source: withoutSuspension(source),
        target: target.exists ? target.text : null,
        behavior: item.conflictBehavior,
        path: fullPath(org, item.site, item.path),
        sourcePath: fullPath(org, sourceRef.site, sourceRef.path),
        site: item.site,
        config: {},
        equivalentSites: [...new Set([sourceRef.site, item.site])],
        recordBaseline: true,
      }).catch((error) => ({ error }));
      if (applied.error) return h.setItem(ctx, item, 'failed', [applied.error.code ?? 'invalid-content']);
      const counts = applied.report.counts ?? {};
      item.report = {
        applied: counts.applied ?? 0,
        keptLocal: counts.keptLocal ?? 0,
        needsReview: counts.needsReview ?? 0,
      };
      let finalHtml = applied.html;
      if (revision) {
        const basis = finalHtml ?? target.text;
        finalHtml = basis ? withMetadataRow(merge.parse(basis), { key: 'translatesource', value: revision }) : basis;
      }
      if (applied.report.outcome === 'skipped') {
        return h.setItem(ctx, item, 'skipped', [applied.report.reason ?? 'exists']);
      }
      if (!finalHtml || (target.exists && finalHtml === target.text)) return h.setItem(ctx, item, 'up-to-date');
      const put = await h.backendCall(() => backend.source.put({
        site: item.site,
        path: item.path,
        body: finalHtml,
        contentType: 'text/html',
        ...(target.exists ? { ifMatch: target.etag } : { ifNoneMatch: '*' }),
      }));
      if (put.status === 412) {
        if (attempt === 0) return applyItem(ctx, item, options, 1);
        return h.setItem(ctx, item, 'stale-plan', ['stale-plan']);
      }
      if ([401, 403].includes(put.status)) return h.denied(ctx, item);
      if (!put.ok) return h.setItem(ctx, item, 'failed', ['backend-error']);
      item.target.etag = put.etag ?? null;
      item.target.exists = true;
      recordApplied(ctx, item, location);
      return undefined;
    }
  }

  async function runCopies(ctx) {
    const items = ctx.job.items.filter((item) => item.op === 'copy' && h.ready(ctx, item));
    if (!items.length) return false;
    await h.pool(ctx, items, async (item) => {
      await h.ensureLease(ctx, 60000);
      h.setItem(ctx, item, 'running');
      await applyItem(ctx, item);
      if (item.state === 'running') h.setItem(ctx, item, 'failed', ['backend-error']);
    });
    await h.save(ctx);
    return true;
  }

  return { applyItem, runCopies };
}
