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
import getElementMetadata from './metadata.js';
import lcsMatches from './lcs.js';
import { ROLLOUT_BASE_KEY, getDiffHash } from './hashes.js';

export const SYNC_STATE_KEY = 'syncstate';

const FORMAT = '1';
const NONE = '-';
const HASH = /^[0-9a-f]{12}$/;
const GROUP_ID = /^[\w.]+$/;

const toPath = (path) => path.toLowerCase();
const isSide = (value) => value === NONE || HASH.test(value);
const sideOf = (value) => (value === NONE ? null : value);

export const record = (base, memo = base, version = '') => ({
  base, memo, version: base ? version : '',
});

function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

function parseRecord(text, versions) {
  const match = text.match(/^([^:@]+)(?::([^@]+))?(?:@(\d+))?$/);
  if (!match) return null;
  const [, base, memo = base, index = '0'] = match;
  const version = versions[Number(index)];
  if (!isSide(base) || !isSide(memo) || version === undefined) return null;
  if (base === NONE && memo === NONE) return null;
  return record(sideOf(base), sideOf(memo), version);
}

const hashList = (text) => (text ? text.split(',') : []);

const withContext = (entry, before, after) => (before.length || after.length
  ? { ...entry, context: { before, after } } : entry);

function parsePending(text, versions) {
  const match = text.match(/^([^=]+)=([^>]*)>([^>@]*)(?:>([^>/@]*)\/([^>/@]*))?(?:@(\d+))?$/);
  if (!match || !GROUP_ID.test(match[1])) return null;
  const [, group, spanText, proposalText, beforeText, afterText, index = '0'] = match;
  const span = spanText ? spanText.split(',').map((rec) => parseRecord(rec, versions)) : [];
  const [proposal, before, after] = [proposalText, beforeText, afterText].map(hashList);
  const version = versions[Number(index)];
  const hashes = [...proposal, ...before, ...after];
  if (span.some((rec) => !rec) || !hashes.every((hash) => HASH.test(hash))
    || version === undefined) return null;
  return [group, withContext({ span, proposal, version }, before, after)];
}

/**
 * Reads a `syncstate` value: `1|<path>|<version ids>|<records>|<pending>[|<rolloutbase hash>]`.
 * @param {String} value
 * @param {String} [path] the page path; a state stored for another path is ignored
 * @returns {{ path: String, records: Object[], pending: Object, rolloutBaseHash?: String }|null}
 */
export function parseSyncState(value, path) {
  const parts = typeof value === 'string' ? value.trim().split('|') : [];
  if (![5, 6].includes(parts.length) || parts[0] !== FORMAT) return null;
  const [, statePath, versionText, recordText, pendingText, rolloutBaseHash] = parts;
  if (rolloutBaseHash !== undefined && !HASH.test(rolloutBaseHash)) return null;
  if (path && toPath(statePath) !== toPath(path)) return null;
  const versions = versionText.split(',').map(decode);
  if (versions.some((version) => version === null)) return null;
  const records = recordText ? recordText.split(';').map((text) => {
    if (!text.startsWith('#')) return parseRecord(text, versions);
    return GROUP_ID.test(text.slice(1)) ? { group: text.slice(1) } : null;
  }) : [];
  const entries = pendingText ? pendingText.split(';').map((text) => parsePending(text, versions)) : [];
  if (records.some((rec) => !rec) || entries.some((entry) => !entry)) return null;
  const state = { path: statePath, records, pending: Object.fromEntries(entries) };
  return rolloutBaseHash ? { ...state, rolloutBaseHash } : state;
}

export const hashRolloutBase = (value) => getDiffHash(String(value ?? '').trim());

export const currentSyncState = (state, rolloutBase) => (
  state?.rolloutBaseHash && hashRolloutBase(rolloutBase) !== state.rolloutBaseHash ? null : state);

function versionTable(records, pending) {
  const counts = new Map();
  [...records, ...pending.flatMap(({ span }) => span)].filter((rec) => rec.base)
    .concat(pending)
    .forEach(({ version = '' }) => counts.set(version, (counts.get(version) || 0) + 1));
  const table = [...counts].sort(([, one], [, other]) => other - one).map(([version]) => version);
  return table.length ? table : [''];
}

function repoint({ records, pending = {} }, upstream, id) {
  const current = new Set(upstream);
  const move = (rec) => (rec.base && current.has(rec.base) ? { ...rec, version: id } : rec);
  return {
    records: records.map((rec) => (rec.group ? rec : move(rec))),
    pending: Object.fromEntries(Object.entries(pending).map(([group, entry]) => [group, {
      ...entry,
      span: entry.span.map(move),
      version: entry.proposal.every((hash) => current.has(hash)) ? id : entry.version,
    }])),
  };
}

export function formatSyncState(state, { upstream = [], version: id = '' } = {}) {
  const { path, rolloutBaseHash: legacyHash } = state;
  const { records, pending = {} } = id ? repoint(state, upstream, id) : state;
  const groups = records.filter((rec) => rec.group).map(({ group }) => group);
  const entries = [...new Set(groups)].filter((group) => pending[group])
    .map((group) => ({ group, ...pending[group] }));
  const versions = versionTable(records, entries);
  const at = (version = '') => {
    const index = versions.indexOf(version);
    return index > 0 ? `@${index}` : '';
  };
  const format = ({ base, memo, version }) => `${base ?? NONE}${
    memo !== base ? `:${memo ?? NONE}` : ''}${base ? at(version) : ''}`;
  const recordText = records.map((rec) => (rec.group ? `#${rec.group}` : format(rec))).join(';');
  const contextText = ({ before = [], after = [] } = {}) => (before.length || after.length
    ? `>${before.join(',')}/${after.join(',')}` : '');
  const pendingText = entries.map(({
    group, span, proposal, context, version,
  }) => `${group}=${span.map(format).join(',')}>${proposal.join(',')}${contextText(context)}${
    at(version)}`).join(';');
  return [FORMAT, toPath(path), versions.map(encodeURIComponent).join(','), recordText, pendingText,
    ...(legacyHash ? [legacyHash] : [])].join('|');
}

export function readSyncState(metadataEl, path) {
  if (!metadataEl) return null;
  const metadata = getElementMetadata(metadataEl);
  const value = metadata[SYNC_STATE_KEY]?.content.textContent;
  return currentSyncState(
    parseSyncState(value, path),
    metadata[ROLLOUT_BASE_KEY]?.content.textContent,
  );
}

/**
 * The records the merge reads: an open group's placeholder expands to its span, tagged with the
 * group. A group that is no longer open expands untagged, so its old records come back.
 */
export function expandRecords({ records, pending }, open = null) {
  return records.flatMap((rec) => {
    if (!rec.group) return [rec];
    const entry = pending[rec.group];
    if (!entry) return [];
    if (open && !open.has(rec.group)) return entry.span;
    const tagged = entry.span.map((spanned) => ({ ...spanned, group: rec.group }));
    return tagged.length ? tagged : [{ ...record(null, null), group: rec.group, marker: true }];
  });
}

export const baseHashes = (records) => records.filter(({ base }) => base).map(({ base }) => base);

export const proposesChange = (records, pending) => [...new Set(records
  .filter(({ group }) => group).map(({ group }) => group))]
  .some((group) => pending[group]
    && pending[group].proposal.join() !== baseHashes(pending[group].span).join());

export const COMMIT_REASON = Object.freeze({
  open: 'open', openNeighbor: 'open-neighbor', neighborChanged: 'neighbor-changed',
});

// The proposals of the groups in one region, paired with its units by position. Section breaks
// pair with an equal break, so a break the page added doesn't shift the content pairs.
function pairRegion(entries, units, breaks) {
  const proposal = entries.flatMap(({ entry }) => entry.proposal
    .map((hash) => ({ hash, version: entry.version })));
  const offered = proposal.filter(({ hash }) => !breaks.has(hash));
  const offeredBreaks = proposal.filter(({ hash }) => breaks.has(hash));
  let next = 0;
  const paired = units.map((hash) => {
    if (breaks.has(hash)) {
      const at = offeredBreaks.findIndex((entry) => entry.hash === hash);
      if (at === -1) return record(null, hash);
      const [{ version }] = offeredBreaks.splice(at, 1);
      return record(hash, hash, version);
    }
    const upstream = offered[next];
    next += 1;
    return upstream ? record(upstream.hash, hash, upstream.version) : record(null, hash);
  });
  return [...paired, ...[...offered.slice(next), ...offeredBreaks]
    .map(({ hash, version }) => record(hash, null, version))];
}

function gaps(records, units) {
  const memos = records.map((rec, idx) => ({ rec, idx }))
    .filter(({ rec }) => !rec.group && rec.memo);
  const anchors = [...lcsMatches(memos.map(({ rec }) => rec.memo), units)]
    .map(([memo, unit]) => [memos[memo].idx, unit]);
  const bounds = [[-1, -1], ...anchors, [records.length, units.length]];
  return bounds.slice(1).map(([end, unitEnd], idx) => {
    const [start, unitStart] = bounds[idx];
    return { records: records.slice(start + 1, end), units: units.slice(unitStart + 1, unitEnd) };
  });
}

const neighborCounts = (records, isPlaceholder) => {
  const first = records.findIndex(isPlaceholder);
  const last = records.findLastIndex(isPlaceholder);
  const count = (list) => list.filter(({ group, memo }) => !group && memo).length;
  return [count(records.slice(0, first)), count(records.slice(last + 1))];
};

export function recordContext(state, units) {
  const pending = { ...state.pending };
  gaps(state.records, units).forEach((gap) => {
    const groups = gap.records.filter(({ group }) => group && pending[group])
      .map(({ group }) => group);
    if (!groups.length) return;
    const first = gap.units.indexOf(null);
    const before = first === -1 ? gap.units : gap.units.slice(0, first);
    const after = first === -1 ? [] : gap.units.slice(gap.units.lastIndexOf(null) + 1);
    const [beforeCount, afterCount] = neighborCounts(
      gap.records,
      ({ group }) => group && pending[group],
    );
    if (before.length !== beforeCount || after.length !== afterCount) return;
    groups.forEach((group) => {
      const { context: _, ...entry } = pending[group];
      pending[group] = withContext(entry, before, after);
    });
  });
  return { ...state, pending };
}

const startsWith = (units, list) => list.every((hash, idx) => units[idx] === hash);

function regionOf({ records, units }, placeholders, pending) {
  const first = records.indexOf(placeholders[0]);
  const last = records.indexOf(placeholders[placeholders.length - 1]);
  const { before = [] } = pending[placeholders[0].group].context ?? {};
  const { after = [] } = pending[placeholders[placeholders.length - 1].group].context ?? {};
  const neighbors = records.map((rec, at) => ({ rec, at }))
    .filter(({ rec }) => !rec.group && rec.memo).map(({ at }) => at);
  if (!neighbors.length && !before.length && !after.length) return units;
  const between = (from, to) => neighbors.some((at) => at > from && at < to);
  const [beforeCount, afterCount] = neighborCounts(records, (rec) => placeholders.includes(rec));
  if (between(first, last) || before.length !== beforeCount || after.length !== afterCount
    || before.length + after.length > units.length || !startsWith(units, before)
    || !startsWith([...units].reverse(), [...after].reverse())) return null;
  return units.slice(before.length, units.length - after.length);
}

/**
 * Records the final content of resolved groups. The page's units are aligned with the memo side
 * of the records; units that match their records are anchors, and a placeholder's region is the
 * page units in the gap that holds it. When the gap also holds edited records, or the rollout saw
 * other units beside the cards, those units must still open and close the gap: they keep their
 * records, and the units between them are the region.
 * @param {Object} state the sync state
 * @param {String[]} units the page's unit hashes, as the next rollout computes them
 * @param {{ open?: Set<String>, breaks?: Set<String> }} [page] groups that still have markers
 *   on the page, and the hashes of its section breaks
 * @returns {{ state: Object, committed: String[], pending: { group: String, reason: String }[] }}
 */
export function commitRecords(state, units, { open = new Set(), breaks = new Set() } = {}) {
  const { records, pending } = state;
  const replaced = new Map();
  const waiting = [];
  gaps(records, units).forEach((gap) => {
    const placeholders = gap.records.filter(({ group }) => group && pending[group]);
    const ready = placeholders.filter(({ group }) => !open.has(group));
    if (!ready.length) return;
    const region = ready.length < placeholders.length ? null : regionOf(gap, placeholders, pending);
    if (!region) {
      const reason = ready.length < placeholders.length
        ? COMMIT_REASON.openNeighbor : COMMIT_REASON.neighborChanged;
      ready.forEach(({ group }) => waiting.push({ group, reason }));
      return;
    }
    const entries = ready.map(({ group }) => ({ group, entry: pending[group] }));
    const paired = pairRegion(entries, region, breaks);
    entries.forEach(({ group }, at) => replaced.set(group, at ? [] : paired));
  });
  records.filter(({ group }) => group && pending[group] && open.has(group))
    .forEach(({ group }) => waiting.push({ group, reason: COMMIT_REASON.open }));
  const next = {
    ...state,
    records: records.flatMap((rec) => (rec.group && replaced.has(rec.group)
      ? replaced.get(rec.group) : [rec])),
    pending: Object.fromEntries(Object.entries(pending)
      .filter(([group]) => !replaced.has(group))),
  };
  const at = (entry) => records.findIndex(({ group }) => group === entry.group);
  waiting.sort((one, other) => at(one) - at(other));
  return { state: next, committed: [...replaced.keys()], pending: waiting };
}
