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
import { applyDnt, restoreDnt } from '../dnt.js';
import { routingFor } from '../translation-config.js';
import {
  CALL_TIMEOUT_MS, RETRIES, OPEN, WAIT_CODES, AMBIGUOUS_CODES, AMBIGUOUS_GATEWAY,
  ACTIVE_BLOCKS, DEFAULT_RETRY_SECONDS, now, fullPath,
} from './helpers.js';
import { relationship } from './apply.js';
import { LEASE_MARGIN_MS } from './store.js';

const SETTLE_MS = 5 * 60 * 1000;
const MAX_SUBMITS = 3;
const MAX_RETRY_SECONDS = 60 * 60;

const uncount = (item) => {
  item.submitAttempts -= 1;
  if (item.submitAttempts <= 0) delete item.submitAttempts;
};

export function classify(result) {
  const codes = (result.gatewayErrors ?? []).map((entry) => entry.code);
  const code = result.error?.code;
  const retryAfter = result.error?.retryAfter
    ?? (result.gatewayErrors ?? []).find((entry) => entry.retryAfter)?.retryAfter;
  if (AMBIGUOUS_CODES.includes(code) || codes.some((one) => AMBIGUOUS_GATEWAY.includes(one))) {
    return { kind: 'ambiguous' };
  }
  const gateway = (result.gatewayErrors ?? []).find((entry) => entry.outcome?.state);
  if (gateway) return { kind: 'state', state: gateway.outcome.state, reason: gateway.outcome.reason };
  if (result.gatewayErrors?.length || WAIT_CODES.includes(code)) return { kind: 'wait', retryAfter };
  if (code === 'vendor-sign-in-required') return { kind: 'state', state: 'blocked', reason: code };
  return { kind: 'state', state: 'failed', reason: code ?? 'vendor-error' };
}

export default function createVendor(deps, h) {
  const {
    org, config, status, merge, connectors, clock, sleep,
  } = deps;

  const members = (ctx, index) => ctx.job.items.filter((item) => item.connectorRef === index);

  const pathsOf = (ctx, list) => [...new Set(list
    .map((item) => ctx.model.locations.get(item.locationId)?.path).filter(Boolean))];

  const canCall = (ctx) => ctx.deadline === Infinity || ctx.deadline - clock() >= CALL_TIMEOUT_MS;

  async function callConnector(ctx, entry, method, input, locations, { retry = true } = {}) {
    if (!canCall(ctx)) return { ok: false, skipped: true };
    await h.ensureLease(ctx, CALL_TIMEOUT_MS + LEASE_MARGIN_MS);
    let result;
    for (let attempt = 0; attempt < (retry ? RETRIES : 1); attempt += 1) {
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

  function holdBack(ctx, list, retryAfter) {
    const seconds = Math.min(retryAfter ?? DEFAULT_RETRY_SECONDS, MAX_RETRY_SECONDS);
    list.forEach((item) => {
      delete item.connectorRef;
      uncount(item);
      h.setItem(ctx, item, 'pending');
      item.retryAt = now(ctx) + seconds * 1000;
    });
  }

  async function prepare(ctx, pending, loaded, translation) {
    const found = [];
    await Promise.all(pending.map(async (item) => {
      const rel = relationship(ctx, item);
      if (rel.reason) return h.setItem(ctx, item, 'blocked', [rel.reason]);
      const route = routingFor(translation.tables, rel.location.language);
      if (!route || !loaded.connectors[route.connector]
        || !translation.tables.connectors.some((row) => row.id === route.connector)) {
        return h.setItem(ctx, item, 'blocked', [route ? 'connector-not-allowed' : 'config-invalid']);
      }
      const page = await h.read(rel.sourceRef.site, rel.sourceRef.path);
      if (page.status === 404) return h.setItem(ctx, item, 'skipped', ['source-missing']);
      if ([401, 403].includes(page.status)) return h.denied(ctx, item);
      if (!page.ok) return h.setItem(ctx, item, 'failed', ['backend-error']);
      const analysis = await status.analyze(page.text, {
        site: rel.sourceRef.site,
        fullPath: fullPath(org, rel.sourceRef.site, rel.sourceRef.path),
        equivalentSites: [rel.sourceRef.site, item.site],
      });
      found.push({
        item,
        connector: route.connector,
        lang: rel.location.language,
        sourceLang: ctx.model.locations.get(rel.location.source).language,
        revision: analysis.fingerprint,
        sourceKey: `${rel.sourceRef.site}:${rel.sourceRef.path}`,
        path: rel.sourceRef.path,
        text: page.text,
      });
      return undefined;
    }));
    return found;
  }

  function groupBatches(found, loaded, dntRules) {
    const langsByPage = new Map();
    found.forEach((one) => {
      const key = `${one.connector}|${one.sourceKey}`;
      langsByPage.set(key, new Set([...(langsByPage.get(key) ?? []), one.lang]));
    });
    const groups = new Map();
    found.forEach((one) => {
      const langs = [...langsByPage.get(`${one.connector}|${one.sourceKey}`)].sort();
      const key = `${one.sourceLang}|${one.connector}|${langs.join(',')}`;
      const group = groups.get(key) ?? {
        connector: one.connector, sourceLang: one.sourceLang, langs, entries: [], pages: new Map(),
      };
      group.entries.push(one);
      group.pages.set(one.sourceKey, { path: one.path, text: one.text });
      groups.set(key, group);
    });
    const batches = [];
    groups.forEach((group) => {
      const caps = loaded.connectors[group.connector].capabilities ?? {};
      const maxItems = caps.maxBatchItems ?? Infinity;
      const maxBytes = caps.maxBatchBytes ?? Infinity;
      let batch = null;
      [...group.pages.entries()].forEach(([sourceKey, page]) => {
        const body = applyDnt({ merge, html: page.text, rules: dntRules });
        if (!batch || batch.docs.length >= maxItems || batch.bytes + body.length > maxBytes) {
          batch = { group, docs: [], bytes: 0, keys: new Set() };
          batches.push(batch);
        }
        batch.docs.push({
          id: sourceKey, kind: 'html', html: body, path: page.path, sourceLang: group.sourceLang,
        });
        batch.bytes += body.length;
        batch.keys.add(sourceKey);
      });
    });
    return batches;
  }

  async function submitOne(ctx, one) {
    const { entry, docs, list } = one;
    const result = await callConnector(ctx, entry, 'submit', {
      submitOptions: entry.submitOptions,
      title: ctx.job.title,
      items: docs,
      targets: entry.langs,
      submissionKey: entry.submissionKey,
    }, pathsOf(ctx, list.map((member) => member.item)), { retry: false });
    if (result.skipped) return 'skipped';
    if (result.ok) {
      entry.state = result.result.state ?? null;
      entry.submit = 'submitted';
      entry.submittedAt = clock();
      ctx.polled.add(one.index);
      list.forEach((member) => {
        delete member.item.submitAttempts;
        h.setItem(ctx, member.item, 'translating');
      });
      return 'ok';
    }
    const verdict = classify(result);
    if (verdict.kind === 'ambiguous') return 'ambiguous';
    if (verdict.kind === 'wait') return { wait: verdict.retryAfter };
    entry.submit = 'abandoned';
    const blocked = verdict.state === 'blocked' && ACTIVE_BLOCKS.includes(verdict.reason);
    list.forEach((member) => {
      delete member.item.connectorRef;
      uncount(member.item);
      h.setItem(ctx, member.item, verdict.state, [verdict.reason]);
    });
    return blocked ? 'dropped' : 'failed';
  }

  function removeDropped(ctx, sent) {
    if (!sent.some((one) => one.dropped)) return;
    const base = sent[0].index;
    const kept = sent.filter((one) => !one.dropped);
    const polled = kept.map((one) => ctx.polled.has(one.index));
    sent.forEach((one) => ctx.polled.delete(one.index));
    ctx.job.connectorJobs.splice(base, sent.length, ...kept.map((one) => one.entry));
    kept.forEach((one, at) => {
      one.list.forEach(({ item }) => {
        if (item.connectorRef === one.index) item.connectorRef = base + at;
      });
      if (polled[at]) ctx.polled.add(base + at);
    });
  }

  async function submitTranslations(ctx) {
    if (!connectors) return false;
    const pending = ctx.job.items.filter((item) => item.op === 'translate'
      && item.connectorRef === undefined && h.ready(ctx, item));
    if (!pending.length || !canCall(ctx)) return false;
    const loaded = await connectors.manifests();
    const translation = await config.effectiveTranslation(ctx.job.site);
    if (!loaded.ok || !translation.ok) {
      pending.forEach((item) => {
        h.setItem(ctx, item, 'pending');
        item.retryAt = now(ctx) + DEFAULT_RETRY_SECONDS * 1000;
      });
      await h.save(ctx);
      return true;
    }
    const found = await prepare(ctx, pending, loaded, translation);
    const dnt = translation.tables['dnt-content-rules'].map((row) => row.content);
    const batches = groupBatches(found, loaded, dnt);
    const prepared = batches.map((batch) => {
      const list = found.filter((one) => one.connector === batch.group.connector
        && batch.keys.has(one.sourceKey) && batch.group.langs.includes(one.lang)
        && batch.group.entries.includes(one));
      const manifest = loaded.connectors[batch.group.connector];
      const entry = {
        connector: batch.group.connector,
        version: manifest.version,
        sourceLang: batch.group.sourceLang,
        langs: batch.group.langs,
        submitOptions: ctx.job.intent.submitOptions?.[batch.group.connector] ?? {},
        submissionKey: globalThis.crypto.randomUUID(),
        submit: 'pending',
        pendingAt: clock(),
        status: {},
        sourceRevisions: Object.fromEntries(list.map((one) => [one.item.key, one.revision])),
        ids: Object.fromEntries(list.map((one) => [one.item.key, one.sourceKey])),
        state: null,
        submittedAt: null,
      };
      ctx.job.connectorJobs.push(entry);
      const index = ctx.job.connectorJobs.length - 1;
      list.forEach((one) => {
        one.item.connectorRef = index;
        one.item.submitAttempts = (one.item.submitAttempts ?? 0) + 1;
      });
      return {
        entry, index, docs: batch.docs, list,
      };
    });
    if (!prepared.length) {
      await h.save(ctx);
      return true;
    }
    await h.save(ctx);
    let stopAt = prepared.length;
    let hold = null;
    for (let at = 0; at < prepared.length && stopAt === prepared.length; at += 1) {
      const outcome = await submitOne(ctx, prepared[at]);
      if (outcome === 'skipped') {
        stopAt = at;
        hold = {};
      } else if (outcome === 'dropped') {
        prepared[at].dropped = true;
      } else if (outcome === 'ambiguous') {
        stopAt = at + 1;
      } else if (typeof outcome === 'object') {
        stopAt = at;
        hold = { retryAfter: outcome.wait };
      }
    }
    const unsent = prepared.slice(stopAt);
    if (unsent.length) {
      ctx.job.connectorJobs.splice(unsent[0].index);
      const held = unsent.flatMap((one) => one.list.map((member) => member.item));
      holdBack(ctx, held, hold?.retryAfter);
    }
    removeDropped(ctx, prepared.slice(0, stopAt));
    await h.save(ctx);
    return true;
  }

  async function recoverPending(ctx) {
    const pending = ctx.job.connectorJobs.map((entry, index) => ({ entry, index }))
      .filter(({ entry, index }) => entry.submit === 'pending'
        && members(ctx, index).some((item) => OPEN.includes(item.state)));
    await pending.reduce(async (previous, { entry, index }) => {
      await previous;
      const list = members(ctx, index).filter((item) => OPEN.includes(item.state));
      const result = await callConnector(
        ctx,
        entry,
        'reconcile',
        { submissionKey: entry.submissionKey },
        pathsOf(ctx, list),
        { retry: false },
      );
      if (result.skipped) return;
      if (result.ok && result.result.notFound) {
        if (clock() - entry.pendingAt > SETTLE_MS) {
          entry.submit = 'abandoned';
          list.forEach((item) => {
            delete item.connectorRef;
            if (item.submitAttempts >= MAX_SUBMITS) h.setItem(ctx, item, 'failed', ['vendor-error']);
            else h.setItem(ctx, item, 'pending');
          });
        }
      } else if (result.ok) {
        entry.state = result.result.state ?? null;
        entry.submit = 'submitted';
        entry.submittedAt = clock();
        list.forEach((item) => {
          delete item.submitAttempts;
          h.setItem(ctx, item, 'translating');
        });
      } else if (result.error?.code === 'not-implemented') {
        entry.submit = 'uncertain';
        list.forEach((item) => h.setItem(ctx, item, 'translating', ['submission-uncertain']));
      } else {
        const verdict = classify(result);
        if (verdict.kind === 'state') {
          list.forEach((item) => h.setItem(ctx, item, verdict.state, [verdict.reason]));
        }
      }
    }, Promise.resolve());
    if (pending.length) await h.save(ctx);
  }

  function failPoll(ctx, list, polled) {
    if (polled.error?.code === 'not-found') {
      list.forEach((item) => h.setItem(ctx, item, 'failed', ['not-found']));
      return;
    }
    const verdict = classify(polled);
    if (verdict.kind === 'state') list.forEach((item) => h.setItem(ctx, item, verdict.state, [verdict.reason]));
    else if (verdict.kind === 'ambiguous') {
      list.forEach((item) => h.setItem(ctx, item, 'failed', [polled.error?.code ?? 'vendor-error']));
    }
  }

  async function pollEntry(ctx, entry, index, apply) {
    const list = members(ctx, index).filter((item) => item.state === 'translating');
    if (!list.length || ctx.out()) return false;
    const locations = pathsOf(ctx, list);
    const polled = await callConnector(ctx, entry, 'status', { state: entry.state }, locations);
    if (polled.skipped) return false;
    if (!polled.ok) {
      failPoll(ctx, list, polled);
      return true;
    }
    let progress = false;
    entry.state = polled.result.state ?? entry.state;
    const reported = polled.result.items ?? [];
    reported.forEach(({ lang, status: value }) => {
      entry.status[lang] = { status: value, progress: polled.result.progress ?? null };
    });
    const byLang = new Map();
    list.forEach((item) => {
      const lang = ctx.model.locations.get(item.locationId)?.language;
      const id = entry.ids?.[item.key];
      const row = reported.find((one) => one.id === id && one.lang === lang);
      if (!row) return;
      if (row.status === 'ready') byLang.set(lang, [...(byLang.get(lang) ?? []), { item, id }]);
      else if (row.status === 'failed') {
        h.setItem(ctx, item, 'failed', [row.error?.code ?? 'vendor-error']);
        item.vendorFailed = true;
        progress = true;
      } else if (row.status === 'cancelled') {
        h.setItem(ctx, item, 'cancelled', ['cancelled']);
        progress = true;
      }
    });
    await h.save(ctx);
    await [...byLang.entries()].reduce(async (before, [lang, ready]) => {
      await before;
      const got = await callConnector(ctx, entry, 'fetch', {
        state: entry.state, lang, ids: [...new Set(ready.map((one) => one.id))],
      }, locations);
      if (got.skipped) return;
      if (!got.ok) {
        failPoll(ctx, ready.map((one) => one.item), got);
        progress = true;
        return;
      }
      entry.state = got.result.state ?? entry.state;
      await h.pool(ctx, ready, async ({ item, id }) => {
        const row = (got.result.items ?? [])
          .find((one) => one.id === id && one.lang === lang && one.html);
        if (!row) return;
        await h.ensureLease(ctx, 60000);
        h.setItem(ctx, item, 'running');
        await apply(ctx, item, {
          html: restoreDnt({ merge, html: row.html }), revision: entry.sourceRevisions[item.key],
        });
        if (item.state === 'running') h.setItem(ctx, item, 'stale-plan', ['stale-plan']);
        progress = true;
      });
    }, Promise.resolve());
    await h.save(ctx);
    return progress;
  }

  async function pollTranslations(ctx, apply) {
    if (!connectors) return false;
    let progress = false;
    await ctx.job.connectorJobs.reduce(async (previous, entry, index) => {
      await previous;
      if (entry.submit !== 'submitted' || ctx.polled.has(index)) return;
      ctx.polled.add(index);
      if (await pollEntry(ctx, entry, index, apply)) progress = true;
    }, Promise.resolve());
    return progress;
  }

  return { submitTranslations, recoverPending, pollTranslations };
}
