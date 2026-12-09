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
import getElementMetadata from '../utils/metadata.js';
import { LOC_MARKERS, isSnapshotPath, removeLocTags } from './regional-diff.js';
import { REASON } from '../utils/markup.js';
import { ROLLOUT_BASE_KEY, ROLLOUT_ORDER_KEY, getDiffHash } from '../utils/hashes.js';
import {
  SYNC_STATE_KEY, baseHashes, expandRecords, proposesChange, readSyncState, record,
} from '../utils/sync-state.js';
import { CONFLICT_POLICY, withDecidedDeletions } from './smart-merge.js';

export const DA_METADATA_SELECTOR = 'body > .da-metadata';
const EMPTY_TAGS = new Set(['DIV', 'P', 'BR']);
export const MAX_UNITS = 2000;

const toBasePath = (path) => path.toLowerCase();

const SPELLING = Symbol('spelling');

// Keeps metadata values exactly as authored (getElementMetadata's `text` is lowercased).
export const readMetadata = (el) => {
  const rows = Object.entries(getElementMetadata(el));
  const metadata = Object.fromEntries(rows.map(([key, { content }]) => [key, content.innerHTML]));
  Object.defineProperty(metadata, SPELLING, {
    value: new Map(rows.map(([key, { key: spelled }]) => [key, spelled])),
  });
  return metadata;
};

export const metadataKey = (metadata, key) => metadata[SPELLING]?.get(key) ?? key;

export function copyMetadataRow(to, from, key) {
  to[key] = from[key];
  to[SPELLING]?.set(key, metadataKey(from, key));
}

export function getRolloutBase(metadataEl, path) {
  const value = getElementMetadata(metadataEl)[ROLLOUT_BASE_KEY]?.content.textContent.trim();
  const parts = value?.split('|') || [];
  if (parts.length !== 2) return null;
  const [basePath, hashes] = parts;
  if (toBasePath(basePath) !== toBasePath(path)) return null;
  const list = hashes ? hashes.split(',') : [];
  return list.every((hash) => /^[0-9a-f]{12}$/.test(hash)) ? list : null;
}

export const formatRolloutBase = (path, hashes) => `${toBasePath(path)}|${hashes.join(',')}`;

// Fingerprint of the blocks upstream swapped, so an unchanged reorder is listed once.
export const formatRolloutOrder = (path, hashes) => `${toBasePath(path)}|${getDiffHash(hashes.join(','))}`;

export const readRolloutOrder = (metadataEl) => getElementMetadata(metadataEl)[ROLLOUT_ORDER_KEY]
  ?.content.textContent.trim();

export const isEmptyMain = (main) => !main.textContent.trim()
  && [...main.querySelectorAll('*')].every((el) => EMPTY_TAGS.has(el.nodeName) && !el.attributes.length);

export const REVIEW_KEYS = ['acceptedhashes', 'rejectedhashes'];

export const getRejected = (el) => (getElementMetadata(el).rejectedhashes?.text || '')
  .split(',').map((hash) => hash.trim()).filter(Boolean);

export function withMetadataRow(doc, {
  key, value, dropKeys = [], extra = [],
}) {
  const page = doc.cloneNode(true);
  let metadata = page.querySelector(DA_METADATA_SELECTOR);
  if (!metadata && value) {
    metadata = page.createElement('div');
    metadata.className = 'da-metadata';
    page.body.insertBefore(metadata, page.querySelector('body > footer'));
  }
  const keyOf = (el) => el.children[0]?.textContent.trim();
  const rows = getElementMetadata(metadata);
  const firsts = new Map();
  [...metadata?.children || []].forEach((el) => {
    const name = keyOf(el)?.toLowerCase();
    if (!name || !rows[name]) return;
    if (firsts.has(name)) el.remove();
    else firsts.set(name, el);
  });
  firsts.forEach((el, name) => el.children[1].replaceWith(rows[name].content.cloneNode(true)));
  const spelled = rows[key]?.key ?? key;
  const removed = [key, ...dropKeys, ...extra.map((row) => row.key)];
  [...metadata?.children || []]
    .filter((el) => removed.includes(keyOf(el)?.toLowerCase()))
    .forEach((el) => el.remove());
  const append = (name, text) => {
    const row = page.createElement('div');
    row.append(page.createElement('div'), page.createElement('div'));
    row.firstElementChild.textContent = name;
    row.lastElementChild.textContent = text;
    metadata.append(row);
  };
  if (value) {
    append(spelled, value);
    extra.filter((row) => row.value)
      .forEach((row) => append(rows[row.key]?.key ?? row.key, row.value));
  }
  if (!doc.sourceShape?.html && !doc.head?.childNodes.length) return page.body.outerHTML;
  const doctype = doc.sourceShape?.doctype ? '<!DOCTYPE html>\n' : '';
  return `${doctype}${page.documentElement.outerHTML}`;
}

// A new sync point also drops the legacy baseline and the recorded upstream order.
export const withSyncStateRow = (doc, value, {
  dropKeys = [], rolloutBase = null,
} = {}) => withMetadataRow(doc, {
  key: SYNC_STATE_KEY,
  value,
  dropKeys: [ROLLOUT_BASE_KEY, ROLLOUT_ORDER_KEY, ...dropKeys],
  extra: rolloutBase ? [{ key: ROLLOUT_BASE_KEY, value: rolloutBase }] : [],
});

const openGroups = (doc) => new Set([...doc.querySelectorAll('main [data-diff-group]')]
  .map((el) => el.getAttribute('data-diff-group')));

// Destination blocks with no matching upstream block (repeated blocks are matched one for one).
export function countLocalBlocks(sourceHashes, destHashes) {
  const available = new Map();
  sourceHashes.forEach((hash) => available.set(hash, (available.get(hash) || 0) + 1));
  return destHashes.filter((hash) => {
    const left = available.get(hash) || 0;
    available.set(hash, left - 1);
    return left <= 0;
  }).length;
}

export default function createSmartOverwrite({ Node, regional }) {
  const {
    regionalDiff, getBlockHashes, getReviewHashes, smartMerge, removeRejectedBlocks, applyDecisions,
    reviewRecords,
  } = regional;

  // Block extraction only reads `main > div` sections; anything else would be silently dropped.
  function getSectionedMain(doc) {
    const main = doc?.querySelectorAll('main').length === 1 && doc.querySelector('body > main');
    const isText = (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim();
    const isLoose = (node) => isText(node)
      || (node.nodeType === Node.ELEMENT_NODE && (node.nodeName !== 'DIV' || [...node.childNodes].some(isText)));
    return main && ![...main.childNodes].some(isLoose) ? main : null;
  }

  // The sync state, or the legacy baseline read as records (see README.md, Migration). Legacy
  // rejected units upstream has and the base doesn't become decided deletions. A hash that
  // matched exactly one of them is done; the others stay in the row.
  async function readState({
    metadataEl, path, source, site, config,
  }) {
    const legacy = getRolloutBase(metadataEl, path);
    const state = readSyncState(metadataEl, path)
      ?? (legacy && { records: legacy.map((hash) => record(hash)), pending: {} });
    if (!state) return null;
    const rejected = getRejected(metadataEl);
    if (!rejected.length) return { ...state, rejected };
    const hashing = { doc: source, site, config };
    const reviewHashes = await getReviewHashes(hashing);
    const upstream = await getBlockHashes(hashing);
    const inBase = new Map();
    baseHashes(expandRecords(state))
      .forEach((hash) => inBase.set(hash, (inBase.get(hash) || 0) + 1));
    const deleted = reviewHashes.map((hash, idx) => idx).filter((idx) => {
      if (!rejected.includes(reviewHashes[idx])) return false;
      const left = inBase.get(upstream[idx]) || 0;
      inBase.set(upstream[idx], left - 1);
      return left <= 0;
    });
    const done = rejected.filter((hash) => reviewHashes.filter((h) => h === hash).length === 1
      && deleted.some((idx) => reviewHashes[idx] === hash));
    return {
      ...state,
      records: withDecidedDeletions(state.records, upstream, deleted, state.pending),
      rejected: rejected.filter((hash) => !done.includes(hash)),
    };
  }

  // An emptied page without records keeps its merge review decisions: rejected blocks stay out.
  async function copySource({
    source, site, config, destMetadataEl, version,
  }) {
    const rejected = getRejected(destMetadataEl);
    const copy = await removeRejectedBlocks({
      doc: source, rejected, site, config,
    });
    const html = copy.querySelector('main').innerHTML;
    const daMetadata = readMetadata(source.querySelector(DA_METADATA_SELECTOR));
    const destMetadata = readMetadata(destMetadataEl);
    REVIEW_KEYS.forEach((key) => {
      if (destMetadata[key]) copyMetadataRow(daMetadata, destMetadata, key);
      else delete daMetadata[key];
    });
    const sourceHashes = await getBlockHashes({ doc: copy, site, config });
    const records = sourceHashes.map((hash) => record(hash, hash, version));
    return {
      html, sourceHashes, daMetadata, state: { records, pending: {} },
    };
  }

  async function decide({
    source, unmarked, state, site, config,
  }) {
    if (!state) return { doc: source.cloneNode(true), decided: new Map(), after: new Map() };
    return applyDecisions({
      source, target: unmarked, records: expandRecords(state), site, config,
    });
  }

  // A two-way merge of the decided source. Decisions come from the records, or from the legacy
  // review hashes when the page has none or the merge records nothing (`legacy`).
  async function twoWay({
    source, decision, unmarked, metadataEl, state, site, config, reason, version, normalizeImages,
    legacy = false,
  }) {
    const reviewed = getElementMetadata(metadataEl);
    const list = (key) => (reviewed[key]?.text || '').split(',')
      .map((hash) => hash.trim()).filter(Boolean);
    const hashes = !state || legacy;
    const accepted = hashes ? list('acceptedhashes') : [];
    const rejected = hashes ? list('rejectedhashes') : state.rejected ?? list('rejectedhashes');
    const main = await regionalDiff(decision.doc, unmarked, accepted, rejected, {
      site, config, reason, normalizeImages,
    });
    const { matched, ...next } = await reviewRecords({
      source,
      main,
      decided: decision.decided,
      after: decision.after,
      rejected,
      accepted,
      target: unmarked,
      version,
      site,
      config,
    });
    return {
      main,
      review: !!main.querySelector(LOC_MARKERS),
      state: next,
      rejectedLeft: rejected.filter((hash) => !matched.includes(hash)),
    };
  }

  async function mergeReview({
    source, dest, metadataEl, state = null, site, config, reason, version,
  }) {
    const unmarked = dest.cloneNode(true);
    removeLocTags(unmarked);
    const decision = await decide({
      source, unmarked, state, site, config,
    });
    const result = await twoWay({
      source, decision, unmarked, metadataEl, state, site, config, reason, version,
    });
    return {
      html: result.main.innerHTML,
      review: result.review,
      reason,
      state: result.state,
      rejectedLeft: result.rejectedLeft,
    };
  }

  // No sync state yet: today's merge, so the author reviews every difference once.
  async function firstRollout({
    source, dest, metadataEl, site, config, version,
  }) {
    const sourceHashes = await getBlockHashes({ doc: source, site, config });
    if (!dest.querySelector(LOC_MARKERS)) {
      const destHashes = await getBlockHashes({ doc: dest, site, config });
      if (sourceHashes.join() === destHashes.join()) {
        return {
          html: dest.querySelector('body > main').innerHTML,
          sourceHashes,
          state: { records: sourceHashes.map((hash) => record(hash, hash, version)), pending: {} },
        };
      }
    }
    const merged = await mergeReview({
      source, dest, metadataEl, site, config, reason: REASON.noBaseline, version,
    });
    return { ...merged, sourceHashes };
  }

  async function smartRollout({
    source, dest, path, site, config, version = '', loadVersionDoc = null, keptPolicy = 'skip',
    conflictPolicy = CONFLICT_POLICY.keepLocal, maxUnits = MAX_UNITS,
    snapshot = isSnapshotPath(path),
  }) {
    if (!dest) {
      return copySource({
        source, site, config, version,
      });
    }
    const metadataEl = dest.querySelector(DA_METADATA_SELECTOR);
    const daMetadata = readMetadata(metadataEl);
    // A snapshot never merges against a sync point: it only keeps the live page's.
    const state = !snapshot && await readState({
      metadataEl, path, source, site, config,
    });
    if (state) {
      const records = expandRecords(state, openGroups(dest));
      const base = baseHashes(records);
      const sourceHashes = await getBlockHashes({ doc: source, site, config });
      if (sourceHashes.join() === base.join() && !proposesChange(records, state.pending)) {
        return { unchanged: true, reordered: false };
      }
      const destHashes = await getBlockHashes({ doc: dest, site, config });
      if (Math.max(sourceHashes.length, destHashes.length) > maxUnits) {
        const merged = await mergeReview({
          source, dest, metadataEl, state, site, config, reason: REASON.pageTooLarge, version,
        });
        return {
          ...merged, sourceHashes, base, reordered: false, daMetadata,
        };
      }
      const merged = await smartMerge({
        records,
        source,
        dest,
        rejected: state.rejected,
        site,
        config,
        version,
        loadVersionDoc,
        keptPolicy,
        conflictPolicy,
        pending: state.pending,
      });
      return {
        ...merged,
        state: { records: merged.records, pending: merged.pending },
        reordered: merged.reordered,
        order: formatRolloutOrder(path, merged.swaps),
        seenOrder: formatRolloutOrder(path, merged.swapsAsBase),
        daMetadata,
        base,
        legacyBase: merged.baseline,
        rejectedLeft: state.rejected,
      };
    }
    const main = getSectionedMain(dest);
    if (main && isEmptyMain(main)) {
      return copySource({
        source, site, config, destMetadataEl: metadataEl, version,
      });
    }
    const merged = await firstRollout({
      source, dest, metadataEl, site, config, version,
    });
    return { ...merged, daMetadata };
  }

  return {
    getSectionedMain, smartRollout, decide, twoWay, reviewRecords,
  };
}
