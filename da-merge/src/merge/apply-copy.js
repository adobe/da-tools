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
import { LOC_MARKERS, isSnapshotPath, removeLocTags } from './regional-diff.js';
import {
  DA_METADATA_SELECTOR, REVIEW_KEYS, MAX_UNITS, readMetadata, getRolloutBase, readRolloutOrder,
  isEmptyMain, withMetadataRow, withSyncStateRow, countLocalBlocks, metadataKey, copyMetadataRow,
  formatRolloutBase,
} from './smart-overwrite.js';
import { ROLLOUT_BASE_KEY, ROLLOUT_ORDER_KEY } from '../utils/hashes.js';
import {
  SYNC_STATE_KEY, formatSyncState, readSyncState, record, hashRolloutBase,
} from '../utils/sync-state.js';
import getElementMetadata from '../utils/metadata.js';
import { BASE_TAG, REASON, diffSummary } from '../utils/markup.js';
import { CONFLICT_POLICY } from './smart-merge.js';

export const BEHAVIORS = ['overwrite', 'merge', 'smart-overwrite', 'create-only'];

export const OUTCOME = {
  written: 'written',
  unchanged: 'unchanged',
  skipped: 'skipped',
  needsReview: 'needs-review',
  incomplete: 'incomplete',
};

const LABEL_KEYS = { local: 'diff-label-local', upstream: 'diff-label-upstream' };
const STORED_HASH_KEYS = ['acceptedhashes', 'rejectedhashes'];
const SYNC_ROWS = [SYNC_STATE_KEY, ROLLOUT_BASE_KEY, ROLLOUT_ORDER_KEY];

export function toPageHtml(main, metadata = {}) {
  const rows = Object.entries(metadata)
    .map(([key, value]) => `<div><div>${metadataKey(metadata, key)}</div><div>${value ?? ''}</div></div>`).join('');
  const metadataHtml = rows ? `\n  <div class="da-metadata">${rows}</div>\n` : '';
  return `
      <body>
        <header></header>
        <main>${main}</main>
        ${metadataHtml}<footer></footer>
      </body>
    `;
}

const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const mainHtml = (doc) => doc.querySelector('body > main')?.innerHTML ?? '';
const collapsed = (html) => html.replace(/(<pre[\s>][\s\S]*?<\/pre>)|\s+/g, (match, pre) => pre ?? ' ');

function withLabels(metadata, labels = {}) {
  Object.entries(LABEL_KEYS).forEach(([side, key]) => {
    if (labels[side]) metadata[key] = labels[side];
  });
  return metadata;
}

const storedRow = (key) => (metadataEl) => getElementMetadata(metadataEl)[key]
  ?.content.textContent.trim() ?? null;
const storedState = storedRow(SYNC_STATE_KEY);
const storedRolloutBase = storedRow(ROLLOUT_BASE_KEY);

const withRolloutBase = (state, rolloutBase) => (rolloutBase
  ? { ...state, rolloutBaseHash: hashRolloutBase(rolloutBase) } : state);

const hashList = (value) => (value || '').split(',').map((hash) => hash.trim()).filter(Boolean);

// Writing the sync state drops the legacy baseline and review rows it replaces, unless it
// writes the legacy baseline too.
function setSyncState(metadata, value, rejectedLeft, rolloutBase = null) {
  metadata[SYNC_STATE_KEY] = escapeHtml(value);
  if (rolloutBase) {
    metadata[ROLLOUT_BASE_KEY] = escapeHtml(rolloutBase);
  } else {
    delete metadata[ROLLOUT_BASE_KEY];
    delete metadata.acceptedhashes;
  }
  if (!rejectedLeft) return;
  if (!rejectedLeft.length) delete metadata.rejectedhashes;
  else if (rejectedLeft.join() !== hashList(metadata.rejectedhashes).join()) {
    metadata.rejectedhashes = rejectedLeft.join(',');
  }
}

function dropOrphanBases(doc) {
  doc.querySelectorAll(BASE_TAG).forEach((base) => {
    const id = base.getAttribute('data-diff-group');
    if (!id || !doc.querySelector(`[data-diff-group="${id}"]:not(${BASE_TAG})`)) base.remove();
  });
}

export const CANONICALIZE_LOSS = 'canonicalize-loss';
const COUNTED = ['img', 'video', 'a[href]'];

const textOf = (el) => (el?.textContent ?? '').replace(/\s+/g, '');

function contentOf(doc) {
  const body = doc.body.cloneNode(true);
  [...body.children].filter((el) => ['HEADER', 'FOOTER'].includes(el.nodeName))
    .forEach((el) => el.remove());
  const counts = COUNTED.map((selector) => body.querySelectorAll(selector).length);
  const metadata = new Map();
  [...body.children].filter((el) => el.classList.contains('da-metadata')).forEach((el) => {
    [...el.children].forEach(({ children: [key, value] }) => {
      const name = textOf(key);
      metadata.set(name, [...(metadata.get(name) || []), textOf(value)]);
    });
    el.remove();
  });
  const rows = [...metadata]
    .map(([name, values]) => [name, [...new Set(values)].sort()])
    .sort(([one], [other]) => one.localeCompare(other));
  return JSON.stringify([textOf(body), counts, rows]);
}

function setMetadataText(doc, key, value) {
  const rows = [...doc.querySelectorAll(`${DA_METADATA_SELECTOR} > div`)];
  const [row, ...others] = rows
    .filter((el) => el.children[0]?.textContent.trim().toLowerCase() === key);
  if (!row?.children[1]) return;
  row.children[1].textContent = value;
  others.forEach((el) => el.remove());
}

export default function createApplyCopy({
  parse, canonicalize, regional, smart,
}) {
  const {
    getBlockHashes, getContentHashes, getReviewHashes, getLegacyReviewHashes,
  } = regional;
  const {
    getSectionedMain, smartRollout, decide, twoWay, reviewRecords,
  } = smart;

  const current = async (doc, version, hashing) => (version
    ? { upstream: await getBlockHashes({ doc, ...hashing }), version } : {});

  const toDoc = (html, side) => {
    const canonical = parse(canonicalize(html));
    if (contentOf(canonical) !== contentOf(parse(html))) {
      const error = new Error('Canonicalizing would change the page content');
      error.code = CANONICALIZE_LOSS;
      error.side = side;
      throw error;
    }
    return canonical;
  };

  function legacyMap(raw, canonical) {
    const map = new Map();
    if (raw.length !== canonical.length) return map;
    raw.forEach((hash, idx) => {
      if (hash && canonical[idx] && hash !== canonical[idx]) map.set(hash, canonical[idx]);
    });
    return map;
  }

  async function hashPairs({ raw, canonical }, hashing) {
    const pair = async (getHashes) => {
      const canonicalHashes = await getHashes({ doc: canonical, ...hashing });
      const rawHashes = await getHashes({ doc: raw, ...hashing });
      return { known: new Set(canonicalHashes), legacy: legacyMap(rawHashes, canonicalHashes) };
    };
    const previous = await getLegacyReviewHashes({ doc: canonical, ...hashing });
    return {
      block: await pair(getBlockHashes),
      review: { ...(await pair(getReviewHashes)), previous },
    };
  }

  const previousAlgorithm = (hashSets, hash) => {
    const found = new Set(hashSets.flatMap((set) => [...(set.review.previous.get(hash) || [])]));
    const [only] = found;
    return found.size === 1 && only !== hash ? only : null;
  };

  async function remapStoredHashes({ docs, target, path, hashing }) {
    const hashSets = await Promise.all(docs.map((doc) => hashPairs(doc, hashing)));
    const lookup = (kind, hash) => {
      if (hashSets.some((set) => set[kind].known.has(hash))) return null;
      const found = hashSets.map((set) => set[kind].legacy.get(hash)).find(Boolean);
      if (found || kind !== 'review') return found;
      return previousAlgorithm(hashSets, hash);
    };
    let remapped = 0;
    const remap = (kind) => (hash) => {
      const found = lookup(kind, hash);
      if (!found) return hash;
      remapped += 1;
      return found;
    };
    const metadata = getElementMetadata(target.querySelector(DA_METADATA_SELECTOR));
    const base = metadata[ROLLOUT_BASE_KEY]?.content.textContent.trim();
    if (base && getRolloutBase(target.querySelector(DA_METADATA_SELECTOR), path)) {
      const [basePath, hashes] = base.split('|');
      const remappedBase = hashes.split(',').map(remap('block')).join(',');
      setMetadataText(target, ROLLOUT_BASE_KEY, `${basePath}|${remappedBase}`);
    }
    STORED_HASH_KEYS.forEach((key) => {
      const value = metadata[key]?.content.textContent.trim();
      if (value) setMetadataText(target, key, value.split(',').map(remap('review')).join(','));
    });
    return remapped;
  }

  async function countUnits({
    html, sourceHashes, base, hashing,
  }) {
    const doc = parse(html);
    removeLocTags(doc);
    const hashes = await getContentHashes({ doc, ...hashing });
    const sourceSet = new Set(sourceHashes);
    const baseSet = new Set(base);
    return {
      applied: hashes.filter((hash) => sourceSet.has(hash) && !baseSet.has(hash)).length,
      localUnits: hashes.filter((hash) => !sourceSet.has(hash)).length,
    };
  }

  function finish({
    html, outcome, reason = null, baseline = null, counts = {}, extra = {},
  }) {
    return {
      html,
      baseline,
      report: {
        outcome,
        reason,
        counts: {
          applied: 0, localUnits: 0, skipped: 0, ...counts,
        },
        keptLocal: [],
        unmarkable: [],
        removedUpstream: 0,
        reordered: false,
        baselineContent: 'n/a',
        legacyHashes: 0,
        ...extra,
      },
    };
  }

  function settle({ html, baseline, report }, target, conflictPolicy) {
    const final = html ? parse(html) : target;
    const summary = final ? diffSummary(final) : { groups: [] };
    const open = !!final?.querySelector(LOC_MARKERS);
    const counted = report.outcome !== OUTCOME.skipped;
    const flagged = conflictPolicy === CONFLICT_POLICY.keepLocal && report.unmarkable.length > 0;
    const incomplete = report.keptLocal.length > 0 || report.unmarkable.length > 0;
    let { outcome } = report;
    if (counted && (open || flagged)) outcome = OUTCOME.needsReview;
    else if (counted && incomplete) outcome = OUTCOME.incomplete;
    const contentChanged = !!html
      && (!target || collapsed(mainHtml(final)) !== collapsed(mainHtml(target)));
    return {
      html,
      baseline,
      report: {
        ...report,
        outcome,
        counts: {
          ...report.counts,
          keptLocal: report.keptLocal.length,
          needsReview: summary.groups.length,
          unmarkable: report.unmarkable.length,
        },
        groups: summary.groups.map(({
          id, reason, sides, kinds,
        }) => ({
          id, reason, sides, kinds,
        })),
        contentChanged,
      },
    };
  }

  async function overwrite({
    source, path, recordBaseline, snapshot, labels, hashing, version, legacyMetadata,
    reason = null,
  }) {
    const copy = source.cloneNode(true);
    removeLocTags(copy);
    const metadata = readMetadata(copy.querySelector(DA_METADATA_SELECTOR));
    const dropped = snapshot ? REVIEW_KEYS : [...REVIEW_KEYS, ...SYNC_ROWS];
    dropped.forEach((key) => delete metadata[key]);
    let baseline = null;
    if (recordBaseline && !snapshot) {
      const hashes = await getBlockHashes({ doc: copy, ...hashing });
      const records = hashes.map((hash) => record(hash, hash, version));
      const rolloutBase = legacyMetadata ? formatRolloutBase(path, hashes) : null;
      baseline = formatSyncState(withRolloutBase({ path, records }, rolloutBase));
      metadata[SYNC_STATE_KEY] = escapeHtml(baseline);
      if (rolloutBase) metadata[ROLLOUT_BASE_KEY] = escapeHtml(rolloutBase);
    }
    const html = toPageHtml(mainHtml(copy), withLabels(metadata, labels));
    const applied = (await getContentHashes({ doc: copy, ...hashing })).length;
    return finish({
      html, outcome: OUTCOME.written, reason, baseline, counts: { applied },
    });
  }

  async function merge({
    source, target, path, recordBaseline, snapshot, labels, hashing, normalizeImages, version,
    legacyMetadata, reason, extra,
  }) {
    const hadMarkup = !!target.querySelector(LOC_MARKERS);
    const unmarked = target.cloneNode(true);
    const cleanSource = source.cloneNode(true);
    removeLocTags(unmarked);
    removeLocTags(cleanSource);
    const metadataEl = target.querySelector(DA_METADATA_SELECTOR);
    const state = readSyncState(metadataEl, path);
    const recording = recordBaseline && !snapshot;
    const rolloutBase = recording && legacyMetadata
      ? formatRolloutBase(path, await getBlockHashes({ doc: cleanSource, ...hashing })) : null;
    const decision = await decide({
      source: cleanSource, unmarked, state, ...hashing,
    });
    const fallback = reason ?? null;
    const same = recording
      ? !hadMarkup && collapsed(mainHtml(decision.doc)) === collapsed(mainHtml(unmarked))
      : decision.doc.body.outerHTML === unmarked.body.outerHTML;
    const stored = readMetadata(metadataEl);
    if (same) {
      let html = null;
      let baseline = null;
      if (recording) {
        const { matched: _, ...next } = await reviewRecords({
          source: cleanSource,
          decided: decision.decided,
          after: decision.after,
          target: unmarked,
          version,
          ...hashing,
        });
        const nextState = withRolloutBase({ path, ...next }, rolloutBase);
        baseline = formatSyncState(nextState);
        const dropKeys = rolloutBase ? [] : ['acceptedhashes'];
        const legacyKeys = [...(rolloutBase ? [] : [ROLLOUT_BASE_KEY]), ROLLOUT_ORDER_KEY];
        const stale = baseline !== storedState(metadataEl)
          || [...legacyKeys, ...dropKeys].some((key) => key in stored)
          || (!!rolloutBase && rolloutBase !== storedRolloutBase(metadataEl));
        if (stale) {
          const upstream = await current(cleanSource, version, hashing);
          baseline = formatSyncState(nextState, upstream);
          html = withSyncStateRow(target, baseline, { dropKeys, rolloutBase });
        }
      } else if (!snapshot && SYNC_ROWS.some((key) => key in stored)) {
        html = withSyncStateRow(target, null);
      }
      return finish({
        html, outcome: OUTCOME.unchanged, reason: fallback, baseline, extra,
      });
    }
    const result = await twoWay({
      source: cleanSource,
      decision,
      unmarked,
      metadataEl,
      state,
      ...hashing,
      normalizeImages,
      version,
      legacy: !recording,
      reason: fallback ?? (hadMarkup ? REASON.reviewingOpenMarkup : REASON.differs),
    });
    const metadata = readMetadata(metadataEl);
    let baseline = null;
    if (!snapshot) {
      SYNC_ROWS.forEach((key) => delete metadata[key]);
      if (recording) {
        baseline = formatSyncState(
          withRolloutBase({ path, ...result.state }, rolloutBase),
          await current(cleanSource, version, hashing),
        );
        setSyncState(metadata, baseline, result.rejectedLeft, rolloutBase);
      }
    }
    const html = toPageHtml(result.main.innerHTML, withLabels(metadata, labels));
    return finish({
      html, outcome: OUTCOME.written, reason: fallback, baseline, extra,
    });
  }

  function versionLoader(loadVersionHtml) {
    const docs = new Map();
    const loader = { state: null, load: null };
    if (typeof loadVersionHtml !== 'function') return loader;
    const fail = (state) => {
      if (loader.state !== 'failed') loader.state = state;
      return null;
    };
    const read = async (id) => {
      let html;
      try {
        html = await loadVersionHtml(id);
      } catch {
        return fail('failed');
      }
      if (typeof html !== 'string' || !html.trim()) return fail('missing');
      try {
        return toDoc(html, 'baseline');
      } catch {
        return fail('failed');
      }
    };
    loader.load = (id) => {
      if (!docs.has(id)) docs.set(id, read(id));
      return docs.get(id);
    };
    return loader;
  }

  async function smartOverwrite({
    source, target, path, snapshot, labels, hashing, version, loadVersionHtml, keptPolicy,
    conflictPolicy, maxUnits, legacyMetadata, extra,
  }) {
    const cleanSource = source.cloneNode(true);
    removeLocTags(cleanSource);
    const metadataEl = target?.querySelector(DA_METADATA_SELECTOR);
    const destMetadata = readMetadata(metadataEl);
    const keptOrder = readRolloutOrder(metadataEl);
    const keptState = storedState(metadataEl);
    const loader = versionLoader(loadVersionHtml);
    const result = await smartRollout({
      source: cleanSource,
      dest: target,
      path,
      snapshot,
      ...hashing,
      version,
      loadVersionDoc: loader.load,
      keptPolicy,
      conflictPolicy,
      maxUnits,
    });
    const newlyReordered = !!result.reordered && result.seenOrder !== keptOrder;
    const reportExtra = {
      ...extra,
      keptLocal: result.keptLocal || [],
      unmarkable: result.unmarkable || [],
      removedUpstream: result.removedUpstream || 0,
      reordered: newlyReordered,
    };
    const order = result.reordered ? result.order : null;
    const keepOrder = (order ?? undefined) === keptOrder;
    if (result.unchanged) {
      const html = keepOrder
        ? null : withMetadataRow(target, { key: ROLLOUT_ORDER_KEY, value: order });
      return finish({
        html, outcome: OUTCOME.unchanged, baseline: keptState, extra: reportExtra,
      });
    }
    const metadata = result.daMetadata;
    const rolloutBase = legacyMetadata && !snapshot
      ? formatRolloutBase(path, result.legacyBase ?? result.sourceHashes) : null;
    let baseline = keptState;
    let unmoved = keptState;
    if (!snapshot) {
      const state = withRolloutBase({ path, ...result.state }, rolloutBase);
      unmoved = formatSyncState(state);
      baseline = formatSyncState(state, await current(cleanSource, version, hashing));
      setSyncState(metadata, baseline, result.rejectedLeft, rolloutBase);
      if (order) metadata[ROLLOUT_ORDER_KEY] = order;
      else delete metadata[ROLLOUT_ORDER_KEY];
    } else if (target) {
      SYNC_ROWS.forEach((key) => {
        if (key in destMetadata) copyMetadataRow(metadata, destMetadata, key);
        else delete metadata[key];
      });
    }
    const legacyRows = (rolloutBase
      ? rolloutBase !== storedRolloutBase(metadataEl)
      : [ROLLOUT_BASE_KEY, 'acceptedhashes'].some((key) => key in destMetadata))
      || hashList(destMetadata.rejectedhashes).join() !== hashList(metadata.rejectedhashes).join();
    if (target && !snapshot && result.pageChanged === false && unmoved === keptState
      && keepOrder && !legacyRows) {
      return finish({
        html: null, outcome: OUTCOME.unchanged, baseline: keptState, extra: reportExtra,
      });
    }
    const html = toPageHtml(result.html, withLabels(metadata, labels));
    const counts = {
      ...(await countUnits({
        html, sourceHashes: result.sourceHashes, base: result.base || [], hashing,
      })),
      skipped: result.skipped || 0,
    };
    let baselineContent = 'n/a';
    if (result.newCards > 0) {
      baselineContent = loader.state || (result.embedded > 0 ? 'embedded' : 'missing');
    }
    return finish({
      html,
      outcome: OUTCOME.written,
      reason: result.reason ?? null,
      baseline,
      counts,
      extra: { ...reportExtra, baselineContent },
    });
  }

  async function applyCopy({
    source, target = null, behavior = 'smart-overwrite', path, sourcePath, site, config,
    equivalentSites = [], recordBaseline = false, labels = {}, sourceVersion = '',
    loadVersionHtml = null, keptPolicy = 'skip', conflictPolicy = CONFLICT_POLICY.keepLocal,
    normalizeImages, maxUnits = MAX_UNITS, legacyMetadata = false,
  }) {
    if (!BEHAVIORS.includes(behavior)) throw new TypeError(`Unknown behavior: ${behavior}`);
    if (!Object.values(CONFLICT_POLICY).includes(conflictPolicy)) {
      throw new TypeError(`Unknown conflict policy: ${conflictPolicy}`);
    }
    if (typeof source !== 'string' || !path) throw new TypeError('applyCopy requires source HTML and a path');
    const hashing = { site, config: { ...config, equivalentSites } };
    const sourceDoc = toDoc(source, 'source');
    const targetDoc = target ? toDoc(target, 'target') : null;
    let legacyHashes = 0;
    if (targetDoc) {
      dropOrphanBases(targetDoc);
      legacyHashes = await remapStoredHashes({
        docs: [
          { raw: parse(source), canonical: sourceDoc },
          { raw: parse(target), canonical: targetDoc },
        ],
        target: targetDoc,
        path,
        hashing,
      });
    }
    const extra = { legacyHashes };
    const targetMain = targetDoc && getSectionedMain(targetDoc);
    const targetMetadata = targetDoc?.querySelector(DA_METADATA_SELECTOR);
    const hasRecords = !!(readSyncState(targetMetadata, path)
      || getRolloutBase(targetMetadata, path));
    const missing = !targetDoc || (targetMain && isEmptyMain(targetMain) && !hasRecords);
    const snapshot = isSnapshotPath(path) || (!!sourcePath && isSnapshotPath(sourcePath));
    const options = {
      source: sourceDoc,
      target: targetDoc,
      path,
      recordBaseline,
      snapshot,
      labels,
      hashing,
      normalizeImages,
      version: typeof sourceVersion === 'string' ? sourceVersion.trim() : '',
      legacyMetadata: !!legacyMetadata,
    };
    let result;
    if (behavior === 'smart-overwrite') {
      result = await smartOverwrite({
        ...options, loadVersionHtml, keptPolicy, conflictPolicy, maxUnits, extra,
      });
    } else if (behavior === 'create-only' && targetDoc) {
      result = finish({ html: null, outcome: OUTCOME.skipped, reason: 'exists' });
    } else if (behavior === 'merge' && !missing) {
      result = await merge({ ...options, extra });
    } else {
      const written = await overwrite(options);
      result = { ...written, report: { ...written.report, ...extra } };
    }
    return settle(result, targetDoc, behavior === 'smart-overwrite' && conflictPolicy);
  }

  async function markInSync({
    source, target, path, site, config, equivalentSites = [], dryRun = false, sourceVersion = '',
    legacyMetadata = false,
  }) {
    if (!path.toLowerCase().endsWith('.html')) return { sync: 'sheet' };
    if (isSnapshotPath(path)) return { sync: 'snapshot' };
    if (!target) return { sync: 'missing' };
    const canonicalTarget = toDoc(target, 'target');
    const hashing = { site, config: { ...config, equivalentSites } };
    const targetDoc = parse(target);
    const main = getSectionedMain(targetDoc);
    if (!main) throw new Error('Unexpected destination content');
    if (isEmptyMain(main)) return { sync: 'missing' };
    if (targetDoc.querySelector(LOC_MARKERS)) return { sync: 'unresolved' };
    const metadataEl = targetDoc.querySelector(DA_METADATA_SELECTOR);
    if (readSyncState(metadataEl, path) || getRolloutBase(metadataEl, path)) return { sync: 'in-sync' };
    const sourceDoc = toDoc(source, 'source');
    if (!getSectionedMain(sourceDoc)) throw new Error('Source content not found or malformed');
    removeLocTags(sourceDoc);
    if (dryRun) {
      const differences = countLocalBlocks(
        await getContentHashes({ doc: sourceDoc, ...hashing }),
        await getContentHashes({ doc: canonicalTarget, ...hashing }),
      );
      return { sync: 'to-mark', differences };
    }
    const version = typeof sourceVersion === 'string' ? sourceVersion.trim() : '';
    const hashes = await getBlockHashes({ doc: sourceDoc, ...hashing });
    const records = hashes.map((hash) => record(hash, hash, version));
    const rolloutBase = legacyMetadata ? formatRolloutBase(path, hashes) : null;
    const baseline = formatSyncState(withRolloutBase({ path, records }, rolloutBase));
    const html = withSyncStateRow(targetDoc, baseline, { dropKeys: REVIEW_KEYS, rolloutBase });
    return { sync: 'marked', baseline, html };
  }

  const readState = (html, path) => readSyncState(
    typeof html === 'string' ? parse(html)?.querySelector(DA_METADATA_SELECTOR) : null,
    path,
  );

  return { applyCopy, markInSync, readSyncState: readState };
}
