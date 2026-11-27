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
import { fail, ok } from '../codes.js';
import { applyDnt, restoreDnt } from '../dnt.js';
import { routingFor } from '../translation-config.js';
import { TRANSLATION_FILE, LOCATIONS_FILE } from '../paths.js';
import { findLocation, sourcePage } from '../tree.js';
import {
  ACTIVE_STATES, LEASE_MS, LEASE_MARGIN_MS, JOBS_DIR, isActive, jobPath,
} from './store.js';
import { EXPECT_ORDER, currentETags } from './plan.js';

const CALL_TIMEOUT_MS = 30000;
const SETTLE_MS = 5 * 60 * 1000;
const CONCURRENCY = 4;
const RETRIES = 3;
const DONE = ['done', 'up-to-date'];
const FAILED = ['failed', 'forbidden', 'stale-plan', 'cancelled'];
const OPEN = ['pending', 'running', 'translating'];

class LostLease extends Error {}

const now = (ctx) => ctx.base.server + (ctx.deps.clock() - ctx.base.local);

export default function createRunner(deps) {
  const {
    org, api, config, status, store, indexStore, merge, connectors, clock, sleep, user, log, view,
  } = deps;
  const client = globalThis.crypto.randomUUID();

  const byKey = (job) => new Map(job.items.map((item) => [item.key, item]));
  const setItem = (ctx, item, state, reasons = []) => {
    item.state = state;
    item.reasons = reasons;
    item.updatedAt = clock();
    ctx.changed = true;
  };

  async function save(ctx) {
    const result = await store.write(ctx.job, ctx.etag);
    if (!result.ok) {
      if (result.status === 412) throw new LostLease('The job changed under this client.');
      throw new Error(`Saving the job failed with status ${result.status}`);
    }
    ctx.etag = result.etag;
    if (result.date) ctx.base = { server: result.date, local: clock() };
    publish(ctx.job, ctx.model);
  }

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

  async function ensureLease(ctx, needMs) {
    const remaining = ctx.job.lease.until - now(ctx);
    if (remaining >= needMs) return;
    ctx.job.lease.until = now(ctx) + LEASE_MS;
    await save(ctx);
  }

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

  const creator = (ctx) => !user || !ctx.job.createdBy || ctx.job.createdBy === user;

  function denied(ctx, item) {
    if (creator(ctx)) setItem(ctx, item, 'forbidden', ['forbidden-target']);
    else setItem(ctx, item, 'pending', ['advancer-forbidden']);
  }

  async function read(site, path) {
    const backend = await api.backend(site);
    return backendCall(() => backend.source.get({ site, path }));
  }

  function relationship(ctx, item) {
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

  const confirmedFor = (ctx, item, etag) => (ctx.confirmed.get(item.key) === etag)
    || (ctx.job.parent && item.destructive && !item.reasons.includes('needs-confirmation'));

  async function applyItem(ctx, item, { html = null, revision = null } = {}) {
    const rel = relationship(ctx, item);
    if (rel.reason) {
      setItem(ctx, item, 'blocked', [rel.reason]);
      return;
    }
    const { location, sourceRef } = rel;
    const backend = await api.backend(item.site);
    const translated = html !== null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const target = await read(item.site, item.path);
      if ([401, 403].includes(target.status)) return denied(ctx, item);
      if (!target.ok && target.status !== 404) {
        return setItem(ctx, item, 'failed', ['backend-error']);
      }
      let source = html;
      if (!translated) {
        const page = await read(sourceRef.site, sourceRef.path);
        if (page.status === 404) return setItem(ctx, item, 'skipped', ['source-missing']);
        if ([401, 403].includes(page.status)) return denied(ctx, item);
        if (!page.ok) return setItem(ctx, item, 'failed', ['backend-error']);
        source = page.text;
        item.source.etag = page.etag ?? item.source.etag;
      }
      const planned = item.target.etag;
      if (item.expect !== 'create' && !target.exists) {
        return setItem(ctx, item, 'stale-plan', ['stale-plan']);
      }
      let destructive = false;
      if (target.exists) {
        const inspected = await status.inspect(ctx.model, location, item.site, item.path);
        const customized = inspected.ok ? inspected.status.customized : null;
        destructive = item.conflictBehavior === 'overwrite' && customized !== false;
        const changed = Boolean(planned) && target.etag !== planned;
        if (changed && !translated && attempt === 0) {
          const worse = inspected.ok && inspected.status.sync === 'pending-review'
            && EXPECT_ORDER.indexOf('conflicts-likely') > EXPECT_ORDER.indexOf(item.expect);
          if (worse) return setItem(ctx, item, 'stale-plan', ['stale-plan']);
        }
      }
      const confirmedByPlan = ctx.planConfirmed?.has(item.key)
        && ctx.planConfirmed.get(item.key) === (planned ?? target.etag);
      if (destructive && !confirmedFor(ctx, item, target.etag) && !confirmedByPlan) {
        item.destructive = true;
        return setItem(ctx, item, translated ? 'translating' : 'pending', ['needs-confirmation']);
      }
      item.destructive = destructive;
      const path = `/${org}/${item.site}${item.path}`;
      const applied = await merge.applyCopy({
        source,
        target: target.exists ? target.text : null,
        behavior: item.conflictBehavior,
        path,
        sourcePath: `/${org}/${sourceRef.site}${sourceRef.path}`,
        site: item.site,
        config: {},
        equivalentSites: [...new Set([sourceRef.site, item.site])],
        recordBaseline: true,
      }).catch((error) => ({ error }));
      if (applied.error) return setItem(ctx, item, 'failed', [applied.error.code ?? 'invalid-content']);
      const counts = applied.report.counts ?? {};
      item.report = {
        applied: counts.applied ?? 0, keptLocal: counts.keptLocal ?? 0, needsReview: counts.needsReview ?? 0,
      };
      let finalHtml = applied.html;
      if (revision) {
        const basis = finalHtml ?? target.text;
        finalHtml = basis ? withMetadataRow(merge.parse(basis), { key: 'translatesource', value: revision }) : basis;
      }
      if (applied.report.outcome === 'skipped') return setItem(ctx, item, 'skipped', [applied.report.reason ?? 'exists']);
      if (!finalHtml || (target.exists && finalHtml === target.text)) {
        return setItem(ctx, item, 'up-to-date');
      }
      const put = await backendCall(() => backend.source.put({
        site: item.site,
        path: item.path,
        body: finalHtml,
        contentType: 'text/html',
        ...(target.exists ? { ifMatch: target.etag } : { ifNoneMatch: '*' }),
      }));
      if (put.status === 412) {
        if (attempt === 0) continue;
        return setItem(ctx, item, 'stale-plan', ['stale-plan']);
      }
      if ([401, 403].includes(put.status)) return denied(ctx, item);
      if (!put.ok) return setItem(ctx, item, 'failed', ['backend-error']);
      item.target.etag = put.etag ?? null;
      item.target.exists = true;
      setItem(ctx, item, item.report.needsReview > 0 ? 'needs-review' : 'done');
      ctx.applied.push({
        location,
        path: item.path,
        lastCopy: {
          at: clock(), by: user ?? null, jobRef: { site: ctx.job.site, jobId: ctx.job.jobId }, counts: item.report,
        },
      });
      return undefined;
    }
    return undefined;
  }

  function parentVerdict(ctx, item, items) {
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

  async function clearReviewed(ctx, items) {
    await Promise.all([...items.values()].filter((item) => item.state === 'needs-review').map(async (item) => {
      const page = await read(item.site, item.path);
      if (page.ok && !merge.parse(page.text).querySelector(LOC_MARKERS)) setItem(ctx, item, 'done');
    }));
  }

  function settleChildren(ctx) {
    const items = byKey(ctx.job);
    let moved = false;
    ctx.job.items.forEach((item) => {
      const waiting = item.state === 'pending' || (item.state === 'blocked' && item.parentKey && items.has(item.parentKey));
      if (!waiting || item.reasons.includes('needs-confirmation')) return;
      const verdict = parentVerdict(ctx, item, items);
      if (verdict.skip) {
        setItem(ctx, item, 'skipped', verdict.skip);
        moved = true;
      } else if (verdict.block && item.state === 'pending') {
        setItem(ctx, item, 'blocked', verdict.block);
        moved = true;
      } else if (verdict.block && item.state === 'blocked' && item.reasons[0] !== verdict.block[0]) {
        setItem(ctx, item, 'blocked', verdict.block);
        moved = true;
      } else if (verdict.go && item.state === 'blocked' && item.parentKey && !item.reasons.includes('config-changed')
        && !item.reasons.includes('config-invalid') && !item.reasons.includes('job-in-flight')
        && !item.reasons.includes('source-pending-review') && !item.reasons.includes('conflict-behavior-not-allowed')) {
        setItem(ctx, item, 'pending');
        moved = true;
      }
    });
    return moved;
  }

  const ready = (ctx, item) => {
    if (item.state !== 'pending') return false;
    if (item.reasons.includes('needs-confirmation') && !ctx.confirmed.has(item.key)) return false;
    if (item.reasons.includes('advancer-forbidden') && !ctx.retryForbidden) return false;
    return parentVerdict(ctx, item, byKey(ctx.job)).go === true;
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

  async function runCopies(ctx) {
    const items = ctx.job.items.filter((item) => item.op === 'copy' && ready(ctx, item));
    if (!items.length) return false;
    await pool(ctx, items, async (item) => {
      setItem(ctx, item, 'running');
      await applyItem(ctx, item);
      if (item.state === 'running') setItem(ctx, item, 'failed', ['backend-error']);
    });
    await save(ctx);
    return true;
  }

  function mapFailure(result) {
    const gateway = result.gatewayErrors?.find((entry) => entry.outcome?.state);
    if (gateway) return { state: gateway.outcome.state, reason: gateway.outcome.reason };
    if (result.gatewayErrors?.length) return { wait: true };
    const code = result.error?.code;
    if (['rate-limited', 'timeout', 'connector-unavailable', 'unauthenticated'].includes(code)) return { wait: true };
    if (code === 'vendor-sign-in-required') return { state: 'blocked', reason: code };
    return { state: 'failed', reason: code ?? 'vendor-error' };
  }

  async function callConnector(ctx, entry, method, input, locations) {
    await ensureLease(ctx, CALL_TIMEOUT_MS + LEASE_MARGIN_MS);
    let result;
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      result = await connectors.call({
        connector: entry.connector,
        method,
        input: { options: ctx.optionsFor(entry.connector), ...input },
        scope: { site: ctx.job.site, locations },
      });
      if (result.ok || result.error?.code !== 'vendor-error' || result.gatewayErrors?.length) break;
      if (attempt < RETRIES - 1) await sleep(500 * 2 ** attempt);
    }
    return result;
  }

  const langOf = (ctx, item) => ctx.model.locations.get(item.locationId)?.language;

  function submissionItems(ctx, entryIndex) {
    return ctx.job.items.filter((item) => item.connectorRef === entryIndex);
  }

  async function submitTranslations(ctx) {
    if (!connectors) return false;
    const pending = ctx.job.items
      .filter((item) => item.op === 'translate' && item.connectorRef === undefined && ready(ctx, item));
    if (!pending.length) return false;
    const loaded = await connectors.manifests();
    const translation = await config.effectiveTranslation(ctx.job.site);
    if (!loaded.ok || !translation.ok) {
      pending.forEach((item) => setItem(ctx, item, 'blocked', ['connector-unavailable']));
      await save(ctx);
      return true;
    }
    const groups = new Map();
    await Promise.all(pending.map(async (item) => {
      const rel = relationship(ctx, item);
      if (rel.reason) return setItem(ctx, item, 'blocked', [rel.reason]);
      const route = routingFor(translation.tables, rel.location.language);
      if (!route || !loaded.connectors[route.connector]
        || !translation.tables.connectors.some((row) => row.id === route.connector)) {
        return setItem(ctx, item, 'blocked', [route ? 'connector-not-allowed' : 'config-invalid']);
      }
      const page = await read(rel.sourceRef.site, rel.sourceRef.path);
      if (page.status === 404) return setItem(ctx, item, 'skipped', ['source-missing']);
      if ([401, 403].includes(page.status)) return denied(ctx, item);
      if (!page.ok) return setItem(ctx, item, 'failed', ['backend-error']);
      const sourceLocation = ctx.model.locations.get(rel.location.source);
      const analysis = await status.analyze(page.text, {
        site: rel.sourceRef.site,
        fullPath: `/${org}/${rel.sourceRef.site}${rel.sourceRef.path}`,
        equivalentSites: [rel.sourceRef.site, item.site],
      });
      const groupKey = `${sourceLocation.language}|${route.connector}`;
      const group = groups.get(groupKey) ?? {
        connector: route.connector, sourceLang: sourceLocation.language, entries: [], pages: new Map(),
      };
      group.entries.push({
        item,
        lang: rel.location.language,
        revision: analysis.fingerprint,
        sourceKey: `${rel.sourceRef.site}:${rel.sourceRef.path}`,
      });
      group.pages.set(`${rel.sourceRef.site}:${rel.sourceRef.path}`, { path: rel.sourceRef.path, text: page.text });
      groups.set(groupKey, group);
      return undefined;
    }));
    const dnt = translation.tables['dnt-content-rules'].map((row) => row.content);
    const prepared = [];
    groups.forEach((group) => {
      const manifest = loaded.connectors[group.connector];
      const maxItems = manifest.capabilities?.maxBatchItems ?? Infinity;
      const maxBytes = manifest.capabilities?.maxBatchBytes ?? Infinity;
      const batches = [];
      let batch = null;
      [...group.pages.entries()].forEach(([sourceKey, page]) => {
        const body = applyDnt({ merge, html: page.text, rules: dnt });
        if (!batch || batch.docs.length >= maxItems || batch.bytes + body.length > maxBytes) {
          batch = { docs: [], bytes: 0, keys: new Set() };
          batches.push(batch);
        }
        batch.docs.push({
          id: sourceKey, kind: 'html', html: body, path: page.path, sourceLang: group.sourceLang,
        });
        batch.bytes += body.length;
        batch.keys.add(sourceKey);
      });
      batches.forEach((one) => {
        const members = group.entries.filter((entry) => one.keys.has(entry.sourceKey));
        const langs = [...new Set(members.map((entry) => entry.lang))];
        const entry = {
          connector: group.connector,
          version: manifest.version,
          sourceLang: group.sourceLang,
          langs,
          submitOptions: ctx.job.intent.submitOptions?.[group.connector] ?? {},
          submissionKey: globalThis.crypto.randomUUID(),
          submit: 'pending',
          pendingAt: clock(),
          status: {},
          sourceRevisions: Object.fromEntries(members.map((member) => [member.item.key, member.revision])),
          state: null,
          submittedAt: null,
        };
        ctx.job.connectorJobs.push(entry);
        const index = ctx.job.connectorJobs.length - 1;
        members.forEach((member) => { member.item.connectorRef = index; });
        prepared.push({
          entry, index, docs: one.docs, members, langs,
        });
      });
    });
    await save(ctx);
    await prepared.reduce(async (previous, one) => {
      await previous;
      await submitOne(ctx, one);
    }, Promise.resolve());
    await save(ctx);
    return true;
  }

  async function submitOne(ctx, { entry, index, docs, members }) {
    const locations = [...new Set(members.map((member) => ctx.model.locations.get(member.item.locationId).path))];
    const result = await callConnector(ctx, entry, 'submit', {
      submitOptions: entry.submitOptions,
      title: ctx.job.title,
      items: docs,
      targets: entry.langs,
      submissionKey: entry.submissionKey,
    }, locations);
    if (result.ok) {
      entry.state = result.result.state ?? null;
      entry.submit = 'submitted';
      entry.submittedAt = clock();
      ctx.polled.add(index);
      members.forEach((member) => setItem(ctx, member.item, 'translating'));
      return;
    }
    const failure = mapFailure(result);
    if (failure.wait && result.error?.code === 'timeout') return;
    members.forEach((member) => { delete member.item.connectorRef; });
    entry.submit = 'abandoned';
    if (failure.wait) return;
    members.forEach((member) => setItem(ctx, member.item, failure.state, [failure.reason]));
  }

  async function recoverPending(ctx) {
    const pending = ctx.job.connectorJobs.map((entry, index) => ({ entry, index }))
      .filter(({ entry, index }) => entry.submit === 'pending'
      && submissionItems(ctx, index).some((item) => OPEN.includes(item.state)));
    await pending.reduce(async (previous, { entry, index }) => {
      await previous;
      const members = submissionItems(ctx, index);
      const paths = [...new Set(members
        .map((item) => ctx.model.locations.get(item.locationId)?.path).filter(Boolean))];
      const result = await callConnector(ctx, entry, 'reconcile', { submissionKey: entry.submissionKey }, paths);
      if (result.ok && result.result.notFound) {
        if (clock() - entry.pendingAt > SETTLE_MS) {
          entry.submit = 'abandoned';
          members.forEach((item) => {
            delete item.connectorRef;
            setItem(ctx, item, 'pending');
          });
        }
      } else if (result.ok) {
        entry.state = result.result.state ?? null;
        entry.submit = 'submitted';
        entry.submittedAt = clock();
        members.forEach((item) => setItem(ctx, item, 'translating'));
      } else {
        entry.submit = 'uncertain';
        members.forEach((item) => setItem(ctx, item, 'translating', ['submission-uncertain']));
      }
    }, Promise.resolve());
    if (pending.length) await save(ctx);
  }

  async function pollTranslations(ctx) {
    if (!connectors) return false;
    let progress = false;
    await ctx.job.connectorJobs.reduce(async (previous, entry, index) => {
      await previous;
      if (entry.submit !== 'submitted' || ctx.polled.has(index)) return;
      ctx.polled.add(index);
      const members = submissionItems(ctx, index).filter((item) => item.state === 'translating');
      if (!members.length || ctx.out()) return;
      const locations = [...new Set(members.map((item) => ctx.model.locations.get(item.locationId)?.path).filter(Boolean))];
      const polled = await callConnector(ctx, entry, 'status', { state: entry.state }, locations);
      if (!polled.ok) {
        const failure = mapFailure(polled);
        if (failure.state === 'failed' && polled.error?.code !== 'not-found') {
          members.forEach((item) => setItem(ctx, item, 'failed', [failure.reason]));
        } else if (polled.error?.code === 'not-found') {
          members.forEach((item) => setItem(ctx, item, 'failed', ['not-found']));
        } else if (failure.state) {
          members.forEach((item) => setItem(ctx, item, failure.state, [failure.reason]));
        }
        progress = true;
        return;
      }
      entry.state = polled.result.state ?? entry.state;
      (polled.result.items ?? []).forEach(({ lang, status: value }) => {
        entry.status[lang] = { status: value, progress: polled.result.progress ?? null };
      });
      const reported = polled.result.items ?? [];
      const readyByLang = new Map();
      members.forEach((item) => {
        const lang = langOf(ctx, item);
        const sourceKey = `${item.source.site}:${item.source.path}`;
        const found = reported.find((row) => row.id === sourceKey && row.lang === lang);
        if (!found) return;
        if (found.status === 'ready') {
          readyByLang.set(lang, [...(readyByLang.get(lang) ?? []), { item, sourceKey }]);
        } else if (found.status === 'failed') {
          setItem(ctx, item, 'failed', [found.error?.code ?? 'vendor-error']);
          progress = true;
        } else if (found.status === 'cancelled') {
          setItem(ctx, item, 'cancelled', ['cancelled']);
          progress = true;
        }
      });
      await save(ctx);
      await [...readyByLang.entries()].reduce(async (before, [lang, list]) => {
        await before;
        const got = await callConnector(ctx, entry, 'fetch', {
          state: entry.state, lang, ids: [...new Set(list.map((one) => one.sourceKey))],
        }, locations);
        if (!got.ok) {
          const failure = mapFailure(got);
          if (failure.state) list.forEach(({ item }) => setItem(ctx, item, failure.state, [failure.reason]));
          progress = true;
          return;
        }
        entry.state = got.result.state ?? entry.state;
        await Promise.all(list.map(async ({ item, sourceKey }) => {
          const row = (got.result.items ?? []).find((one) => one.id === sourceKey && one.lang === lang && one.html);
          if (!row) return;
          setItem(ctx, item, 'running');
          await applyItem(ctx, item, { html: restoreDnt({ merge, html: row.html }), revision: entry.sourceRevisions[item.key] });
          if (item.state === 'running') setItem(ctx, item, 'stale-plan', ['stale-plan']);
          progress = true;
        }));
      }, Promise.resolve());
      await save(ctx);
    }, Promise.resolve());
    return progress;
  }

  function deriveState(ctx) {
    const { job } = ctx;
    const items = byKey(job);
    const open = job.items.filter((item) => OPEN.includes(item.state)
      || (item.state === 'blocked' && waitingOnParent(item, items)));
    const followPending = job.followUps.some((entry) => entry.state === 'pending');
    const runnable = job.items.some((item) => (item.state === 'pending' && (ready(ctx, item)
      || item.reasons.includes('advancer-forbidden'))) || item.reasons.includes('needs-confirmation'));
    const submittable = job.items.some((item) => item.state === 'translating'
      && job.connectorJobs[item.connectorRef]?.submit === 'pending');
    if (!open.length && !followPending) {
      const bad = job.items.some((item) => ['failed', 'forbidden', 'stale-plan', 'cancelled', 'blocked'].includes(item.state));
      return bad ? 'done-with-issues' : 'done';
    }
    if (runnable || submittable || (followPending && followReady(ctx))) return 'paused';
    return 'waiting';
  }

  function waitingOnParent(item, items) {
    const parent = item.parentKey ? items.get(item.parentKey) : null;
    if (!parent) return item.reasons.includes('job-in-flight');
    return OPEN.includes(parent.state) || parent.state === 'needs-review'
      || (parent.state === 'blocked' && waitingOnParent(parent, items))
      || item.reasons.includes('job-in-flight');
  }

  function followReady(ctx) {
    const items = byKey(ctx.job);
    return ctx.job.followUps.some((entry) => entry.state === 'pending' && followParents(entry, items).length
      && followParents(entry, items).every((parent) => !OPEN.includes(parent.state) && parent.state !== 'needs-review'));
  }

  const followParents = (entry, items) => entry.items.map((one) => items.get(one.parentKey)).filter(Boolean);

  async function createFollowUps(ctx) {
    const items = byKey(ctx.job);
    let progress = false;
    await ctx.job.followUps.reduce(async (previous, entry) => {
      await previous;
      const parents = followParents(entry, items);
      if (entry.state !== 'pending' || !parents.length) return;
      if (parents.some((parent) => OPEN.includes(parent.state) || parent.state === 'needs-review'
        || (parent.state === 'blocked' && waitingOnParent(parent, items)))) return;
      const backend = await api.backend(entry.site);
      const access = await backend.permissions({ site: entry.site, path: JOBS_DIR });
      if (access.known && !access.write) return;
      const jobId = `${ctx.job.jobId}-${entry.site}`;
      const carried = entry.items.map((one) => {
        const parent = items.get(one.parentKey);
        const good = parent && (DONE.includes(parent.state) || (parent.state === 'skipped' && parent.reasons.includes('exists')));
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
          source: { site: parent?.site ?? ctx.job.site, path: one.path, etag: null },
          target: { etag: one.targetEtag ?? null },
          report: null,
          updatedAt: clock(),
        };
      });
      const carriedKeys = new Set(carried.map((one) => one.key));
      const adopted = ctx.job.followUps.filter((other) => other !== entry && other.state === 'pending'
        && other.items.some((one) => carriedKeys.has(one.parentKey)));
      const first = entry.items[0]?.locationId;
      const probe = { locationId: first, source: ctx.job.snapshot.find((one) => one.locationId === first)?.source };
      const changed = JSON.stringify(entry.configETags) !== JSON.stringify(await currentETags(deps, probe));
      if (changed) {
        carried.forEach((one) => {
          one.state = 'pending';
          one.reasons = ['needs-confirmation', 'config-changed'];
        });
      }
      const record = {
        version: 1,
        jobId,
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
        snapshot: ctx.job.snapshot.filter((row) => carried.some((one) => one.locationId === row.locationId)),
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
    if (progress) await save(ctx);
    return progress;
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
        if (!location || location.source !== row.source || location.language !== row.language) return 'config-changed';
        const mode = item.op === 'translate' ? 'translate' : 'copy';
        if (!location.modes.includes(mode)) return 'config-changed';
        if (!location.conflictBehaviors.includes(item.conflictBehavior)) return 'config-changed';
        if (!location.valid) return 'config-invalid';
        if (item.op === 'translate' && location.translateBlocked) return 'config-invalid';
        if (item.op === 'translate' && (!translation.ok || translation.scope !== row.translationScope
          || translation.configSite !== row.translationSite)) return 'config-changed';
        return null;
      })();
      if (reason) setItem(ctx, item, 'blocked', [reason]);
    });
  }

  async function syncIndex(ctx) {
    const { job } = ctx;
    const groups = new Map();
    job.items.forEach((item) => {
      const list = groups.get(item.locationId) ?? [];
      list.push(item);
      groups.set(item.locationId, list);
    });
    const active = isActive(job);
    await Promise.all([...groups.entries()].map(async ([locationId, list]) => {
      const location = ctx.model.locations.get(locationId);
      if (!location) return;
      const unfinished = list.filter((item) => OPEN.includes(item.state)
        || item.state === 'blocked' || item.reasons.includes('needs-confirmation'));
      await indexStore.update(location.site, location, (index) => {
        index.jobs = index.jobs.filter((entry) => entry.ref.jobId !== job.jobId);
        if (active && unfinished.length) {
          index.jobs.push({ ref: { site: job.site, jobId: job.jobId }, items: unfinished.map((item) => item.path) });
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
    ctx.applied.forEach((one) => {
      byLocation.set(one.location.id, [...(byLocation.get(one.location.id) ?? []), one]);
    });
    await Promise.all([...byLocation.values()].map((list) => status.recordApplied(ctx.model, list[0].location, list)));
    ctx.applied = [];
  }

  async function advance(ref, {
    budgetMs, confirmDestructive = [], planConfirmed = null,
  } = {}) {
    const loaded = await store.read(ref);
    if (!loaded.ok) {
      return loaded.status === 404
        ? fail('config-invalid', `The job ${ref.jobId} does not exist.`)
        : fail('backend-error', `Reading the job failed with status ${loaded.status}`, { status: loaded.status });
    }
    const { job } = loaded;
    if (!isActive(job)) return ok({ job, etag: loaded.etag });
    const backend = await api.backend(job.site);
    const access = await backend.permissions({ site: job.site, path: JOBS_DIR });
    if (access.known && !access.write) return fail('no-loc-write', 'No write access to .da/loc/ in this site.');
    const base = { server: loaded.now, local: clock() };
    const { lease } = job;
    if (lease && lease.by.client !== client) {
      const left = lease.until - loaded.now;
      if (left > 0 && left <= LEASE_MS + LEASE_MARGIN_MS) return ok({ job, etag: loaded.etag, leased: true });
    }
    config.clear();
    const { model } = await config.modelFor(job.site);
    const ctx = {
      deps,
      job,
      etag: loaded.etag,
      base,
      model,
      applied: [],
      polled: new Set(),
      changed: false,
      confirmed: new Map(confirmDestructive.map(({ key, targetEtag }) => [key, targetEtag])),
      planConfirmed,
      deadline: budgetMs === undefined ? Infinity : clock() + budgetMs,
      out: () => clock() >= ctx.deadline,
      optionsFor: () => ({}),
    };
    const translation = await config.effectiveTranslation(job.site);
    ctx.optionsFor = (connector) => Object.fromEntries((translation.ok ? translation.tables.options : [])
      .filter((row) => row.connector === connector).map((row) => [row.key, row.value]));
    job.lease = { by: { client, user: user ?? null }, until: now(ctx) + LEASE_MS };
    job.state = 'running';
    try {
      await save(ctx);
      await checkSnapshot(ctx);
      await recoverPending(ctx);
      for (let pass = 0; pass < 100 && !ctx.out(); pass += 1) {
        await clearReviewed(ctx, byKey(job));
        let progress = settleChildren(ctx);
        progress = (await runCopies(ctx)) || progress;
        progress = (await submitTranslations(ctx)) || progress;
        progress = (await pollTranslations(ctx)) || progress;
        progress = (await createFollowUps(ctx)) || progress;
        if (!progress) break;
      }
      job.state = deriveState(ctx);
      job.lease = null;
      await save(ctx);
      await syncIndex(ctx);
    } catch (error) {
      if (error instanceof LostLease) {
        const latest = await store.read(ref);
        return latest.ok ? ok({ job: latest.job, etag: latest.etag, leased: true }) : fail('backend-error', error.message);
      }
      log('advance-failed', { message: error.message });
      try {
        job.lease = null;
        job.state = deriveState(ctx);
        await save(ctx);
      } catch {
        return fail('backend-error', error.message);
      }
      return fail('backend-error', error.message);
    }
    return ok({ job, etag: ctx.etag });
  }

  return {
    advance, client, deriveState, TRANSLATION_FILE, LOCATIONS_FILE, jobPath, ACTIVE_STATES, FAILED,
  };
}
