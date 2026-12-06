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
  DA_METADATA_SELECTOR, REVIEW_KEYS, MAX_UNITS, readMetadata, getRolloutBase, formatRolloutBase,
  readRolloutOrder, readBaselineVersion, normalizeBaselineVersion, isEmptyMain, withMetadataRow,
  withBaselineRow, countLocalBlocks, metadataKey,
} from './smart-overwrite.js';
import {
  ROLLOUT_BASE_KEY, ROLLOUT_ORDER_KEY, ROLLOUT_BASE_VERSION_KEY,
} from '../utils/hashes.js';
import getElementMetadata from '../utils/metadata.js';
import { BASE_TAG, REASON, diffSummary } from '../utils/markup.js';

export const BEHAVIORS = ['overwrite', 'merge', 'smart-overwrite', 'create-only'];

export const OUTCOME = {
  written: 'written',
  unchanged: 'unchanged',
  skipped: 'skipped',
  needsReview: 'needs-review',
};

const LABEL_KEYS = { local: 'diff-label-local', upstream: 'diff-label-upstream' };
const STORED_HASH_KEYS = ['acceptedhashes', 'rejectedhashes'];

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
    regionalDiff, getBlockHashes, getContentHashes, getReviewHashes, getLegacyReviewHashes,
  } = regional;
  const { getSectionedMain, smartRollout } = smart;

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
      keptLocal: hashes.filter((hash) => !sourceSet.has(hash)).length,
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
        counts: { applied: 0, keptLocal: 0, ...counts },
        skipped: 0,
        removedUpstream: 0,
        reordered: false,
        baselineContent: 'n/a',
        legacyHashes: 0,
        ...extra,
      },
    };
  }

  function settle({ html, baseline, report }, target) {
    const final = html ? parse(html) : target;
    const summary = final ? diffSummary(final) : { groups: [] };
    const open = !!final?.querySelector(LOC_MARKERS);
    const reviewed = open && report.outcome !== OUTCOME.skipped;
    const outcome = reviewed ? OUTCOME.needsReview : report.outcome;
    const contentChanged = !!html
      && (!target || collapsed(mainHtml(final)) !== collapsed(mainHtml(target)));
    return {
      html,
      baseline,
      report: {
        ...report,
        outcome,
        counts: { ...report.counts, needsReview: summary.groups.length },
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
    source, path, recordBaseline, snapshot, labels, hashing, version, reason = null,
  }) {
    const copy = source.cloneNode(true);
    removeLocTags(copy);
    const metadata = readMetadata(copy.querySelector(DA_METADATA_SELECTOR));
    const dropped = snapshot ? REVIEW_KEYS : [
      ...REVIEW_KEYS, ROLLOUT_BASE_KEY, ROLLOUT_ORDER_KEY, ROLLOUT_BASE_VERSION_KEY,
    ];
    dropped.forEach((key) => delete metadata[key]);
    let baseline = null;
    if (recordBaseline && !snapshot) {
      baseline = formatRolloutBase(path, await getBlockHashes({ doc: copy, ...hashing }));
      metadata[ROLLOUT_BASE_KEY] = baseline;
      if (version) metadata[ROLLOUT_BASE_VERSION_KEY] = escapeHtml(version);
    }
    const html = toPageHtml(mainHtml(copy), withLabels(metadata, labels));
    const applied = (await getContentHashes({ doc: copy, ...hashing })).length;
    return finish({
      html, outcome: OUTCOME.written, reason, baseline, counts: { applied },
    });
  }

  async function merge({
    source, target, path, recordBaseline, snapshot, labels, hashing, normalizeImages, version,
    reason, extra,
  }) {
    const hadMarkup = !!target.querySelector(LOC_MARKERS);
    const unmarked = target.cloneNode(true);
    const cleanSource = source.cloneNode(true);
    removeLocTags(unmarked);
    removeLocTags(cleanSource);
    const metadataEl = target.querySelector(DA_METADATA_SELECTOR);
    const record = recordBaseline && !snapshot;
    const baseline = record
      ? formatRolloutBase(path, await getBlockHashes({ doc: cleanSource, ...hashing }))
      : null;
    const fallback = reason ?? null;
    const same = record
      ? !hadMarkup && collapsed(mainHtml(cleanSource)) === collapsed(mainHtml(unmarked))
      : cleanSource.body.outerHTML === unmarked.body.outerHTML;
    if (same) {
      const stale = baseline !== readMetadata(metadataEl)[ROLLOUT_BASE_KEY]
        || version !== readBaselineVersion(metadataEl, path);
      const stored = readMetadata(metadataEl);
      const rowKeys = [ROLLOUT_BASE_KEY, ROLLOUT_ORDER_KEY, ROLLOUT_BASE_VERSION_KEY];
      const dropped = !record && !snapshot && rowKeys.some((key) => key in stored);
      let html = null;
      if (record && stale) html = withBaselineRow(target, baseline, { version });
      else if (dropped) html = withBaselineRow(target, null);
      return finish({
        html, outcome: OUTCOME.unchanged, reason: fallback, baseline, extra,
      });
    }
    const stored = getElementMetadata(metadataEl);
    const list = (key) => stored[key]?.text?.split(',').map((hash) => hash.trim()).filter(Boolean) || [];
    const diffed = await regionalDiff(cleanSource, unmarked, list('acceptedhashes'), list('rejectedhashes'), {
      ...hashing,
      normalizeImages,
      reason: fallback ?? (hadMarkup ? REASON.reviewingOpenMarkup : REASON.differs),
    });
    const metadata = readMetadata(metadataEl);
    if (!snapshot) {
      delete metadata[ROLLOUT_ORDER_KEY];
      delete metadata[ROLLOUT_BASE_VERSION_KEY];
      if (baseline) metadata[ROLLOUT_BASE_KEY] = baseline;
      else delete metadata[ROLLOUT_BASE_KEY];
      if (baseline && version) metadata[ROLLOUT_BASE_VERSION_KEY] = escapeHtml(version);
    }
    const html = toPageHtml(diffed.innerHTML, withLabels(metadata, labels));
    return finish({
      html, outcome: OUTCOME.written, reason: fallback, baseline, extra,
    });
  }

  async function smartOverwrite({
    source, target, path, snapshot, labels, hashing, baselineHtml, loadBaselineHtml, version,
    maxUnits, extra,
  }) {
    const cleanSource = source.cloneNode(true);
    removeLocTags(cleanSource);
    const metadataEl = target?.querySelector(DA_METADATA_SELECTOR);
    const destMetadata = readMetadata(metadataEl);
    const keptBase = destMetadata[ROLLOUT_BASE_KEY];
    const keptOrder = readRolloutOrder(metadataEl);
    const keptVersion = readMetadata(metadataEl)[ROLLOUT_BASE_VERSION_KEY];
    let loadState = null;
    const toBaselineDoc = (html) => {
      try {
        return toDoc(html, 'baseline');
      } catch {
        loadState = 'failed';
        return null;
      }
    };
    const baselineDoc = baselineHtml ? toBaselineDoc(baselineHtml) : null;
    const loadBaselineDoc = !baselineHtml && typeof loadBaselineHtml === 'function'
      ? async () => {
        let html;
        try {
          html = await loadBaselineHtml();
        } catch {
          loadState = 'failed';
          return null;
        }
        if (typeof html !== 'string' || !html.trim()) {
          loadState = 'missing';
          return null;
        }
        loadState = 'loaded';
        return toBaselineDoc(html);
      }
      : null;
    const result = await smartRollout({
      source: cleanSource,
      dest: target,
      path,
      snapshot,
      ...hashing,
      baselineDoc,
      loadBaselineDoc,
      maxUnits,
    });
    const newlyReordered = !!result.reordered && result.seenOrder !== keptOrder;
    const reportExtra = {
      ...extra,
      skipped: result.skipped || 0,
      removedUpstream: result.removedUpstream || 0,
      reordered: newlyReordered,
    };
    if (result.unchanged) {
      const value = result.reordered ? result.order : null;
      const ordered = (value ?? undefined) === keptOrder
        ? null : withMetadataRow(target, { key: ROLLOUT_ORDER_KEY, value });
      const refresh = !snapshot && !!version && version !== readBaselineVersion(metadataEl, path);
      let html = ordered;
      if (refresh) {
        html = withMetadataRow(ordered ? parse(ordered) : target, {
          key: ROLLOUT_BASE_VERSION_KEY, value: version,
        });
      }
      return finish({
        html, outcome: OUTCOME.unchanged, baseline: keptBase ?? null, extra: reportExtra,
      });
    }
    const metadata = result.daMetadata;
    let baseline = keptBase ?? null;
    if (!snapshot) {
      baseline = formatRolloutBase(path, result.sourceHashes);
      metadata[ROLLOUT_BASE_KEY] = baseline;
      if (version) metadata[ROLLOUT_BASE_VERSION_KEY] = escapeHtml(version);
      else delete metadata[ROLLOUT_BASE_VERSION_KEY];
      if (result.reordered) metadata[ROLLOUT_ORDER_KEY] = result.order;
      else delete metadata[ROLLOUT_ORDER_KEY];
    } else if (target) {
      if (keptBase) metadata[ROLLOUT_BASE_KEY] = keptBase;
      else delete metadata[ROLLOUT_BASE_KEY];
      if (keptOrder) metadata[ROLLOUT_ORDER_KEY] = destMetadata[ROLLOUT_ORDER_KEY];
      else delete metadata[ROLLOUT_ORDER_KEY];
      if (keptVersion) metadata[ROLLOUT_BASE_VERSION_KEY] = keptVersion;
      else delete metadata[ROLLOUT_BASE_VERSION_KEY];
    }
    const html = toPageHtml(result.html, withLabels(metadata, labels));
    const base = getRolloutBase(metadataEl, path) || [];
    const counts = await countUnits({
      html, sourceHashes: result.sourceHashes, base, hashing,
    });
    const hasGroups = !!parse(html).querySelector('[data-diff-group]');
    let baselineContent = 'n/a';
    if (hasGroups && result.reason !== REASON.noBaseline) {
      baselineContent = parse(html).querySelector(BASE_TAG) ? 'embedded' : 'missing';
      if (loadState === 'failed' || loadState === 'missing') baselineContent = loadState;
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
    equivalentSites = [], recordBaseline = false, labels = {}, baselineHtml = null,
    loadBaselineHtml = null, baselineVersion = null, normalizeImages, maxUnits = MAX_UNITS,
  }) {
    if (!BEHAVIORS.includes(behavior)) throw new TypeError(`Unknown behavior: ${behavior}`);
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
    const missing = !targetDoc || (targetMain && isEmptyMain(targetMain));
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
      version: normalizeBaselineVersion(baselineVersion),
    };
    let result;
    if (behavior === 'smart-overwrite') {
      result = await smartOverwrite({
        ...options, baselineHtml, loadBaselineHtml, maxUnits, extra,
      });
    } else if (behavior === 'create-only' && targetDoc) {
      result = finish({ html: null, outcome: OUTCOME.skipped, reason: 'exists' });
    } else if (behavior === 'merge' && !missing) {
      result = await merge({ ...options, extra });
    } else {
      const written = await overwrite(options);
      result = { ...written, report: { ...written.report, ...extra } };
    }
    return settle(result, targetDoc);
  }

  async function markInSync({
    source, target, path, site, config, equivalentSites = [], dryRun = false,
    baselineVersion = null,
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
    if (getRolloutBase(targetDoc.querySelector(DA_METADATA_SELECTOR), path)) return { sync: 'in-sync' };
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
    const baseline = formatRolloutBase(path, await getBlockHashes({ doc: sourceDoc, ...hashing }));
    const html = withBaselineRow(targetDoc, baseline, { version: baselineVersion });
    return { sync: 'marked', baseline, html };
  }

  const readVersion = (html, path) => readBaselineVersion(
    typeof html === 'string' ? parse(html)?.querySelector(DA_METADATA_SELECTOR) : null,
    path,
  );

  return { applyCopy, markInSync, readBaselineVersion: readVersion };
}
