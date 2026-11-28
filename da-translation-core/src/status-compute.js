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
import { remapBase } from './hashing.js';

export const SYNC_ORDER = [
  'translating', 'pending-review', 'unknown', 'source-pending-review', 'source-missing',
  'no-baseline', 'behind', 'current',
];

const baseOf = (tag) => String(tag).split('-')[0].toLowerCase();

export const isTranslateRelationship = (location, sourceLocation) => Boolean(sourceLocation)
  && location.modes.includes('translate')
  && baseOf(sourceLocation.language) !== baseOf(location.language);

export function publishState(side, lastModified) {
  if (!side || side.status === null || side.status === undefined) return 'unknown';
  if (side.status === 404) return 'none';
  if (side.status !== 200 || !lastModified || !side.lastModified) return 'unknown';
  return side.lastModified >= lastModified ? 'current' : 'behind';
}

function relationOf({
  location, target, hasSource, baseline, suspended,
}) {
  if (!location.source) return 'root';
  if (!target.exists) return 'not-created';
  if (suspended) return 'suspended';
  return !baseline && !hasSource ? 'independent' : 'copied';
}

function compare({
  translate, meta, source, target,
}) {
  if (translate) {
    const customized = meta.base
      ? remapBase(meta.base, [source.analysis, target.analysis]).join(',') !== target.analysis.hashes.join(',')
      : null;
    return { behind: meta.translatesource !== source.analysis.fingerprint, customized };
  }
  const mapped = remapBase(meta.base, [source.analysis, target.analysis]).join(',');
  return {
    behind: mapped !== source.analysis.hashes.join(','),
    customized: mapped !== target.analysis.hashes.join(','),
  };
}

export function recordsSource({
  translate, source, target, revision,
}) {
  const meta = target.analysis?.meta ?? {};
  if (translate) return Boolean(revision) && meta.translatesource === revision;
  if (!meta.base || !source?.analysis) return false;
  return !compare({
    translate, meta, source, target,
  }).behind;
}

function evaluate({
  location, translate, target, source, redacted, job,
}) {
  const flags = new Set();
  const reasons = [];
  const mark = (value, reason) => {
    flags.add(value);
    if (reason && !reasons.includes(reason)) reasons.push(reason);
  };
  const meta = target.analysis?.meta ?? {};
  const hasSource = Boolean(source?.exists);
  let customized = null;
  if (job?.state === 'translating') mark('translating', 'translating');
  if (target.exists && target.analysis?.markers) mark('pending-review', 'pending-review');
  if (!location.source) {
    flags.add('current');
  } else if (redacted) {
    mark('unknown', 'source-not-readable');
  } else if (target.exists) {
    const baseline = translate ? Boolean(meta.translatesource) : Boolean(meta.base);
    const legacy = translate && !baseline && (meta.hasBase || hasSource);
    if (legacy) mark('unknown', 'translation-baseline-missing');
    if (hasSource && source.analysis.markers) mark('source-pending-review', 'source-pending-review');
    if (!hasSource && (baseline || (translate && meta.hasBase))) mark('source-missing', 'source-missing');
    if (!baseline && !legacy && hasSource) mark('no-baseline');
    if (!baseline && !legacy && !hasSource) flags.add('current');
    if (baseline && hasSource) {
      const result = compare({
        translate, meta, source, target,
      });
      customized = result.customized;
      flags.add(result.behind ? 'behind' : 'current');
    }
  } else if (hasSource) mark('unknown');
  else mark('source-missing', 'source-missing');
  return { flags, reasons, customized };
}

export const actionsFor = ({
  location, relationState, target, source, redacted, writable, destructive,
}) => {
  const suspended = relationState === 'suspended';
  const copied = relationState === 'copied';
  const hasSource = Boolean(source?.exists);
  const allowed = (mode) => !location.source || location.modes.includes(mode);
  const base = {
    enabled: Boolean(location.source) && !suspended && writable && hasSource && !redacted,
    reasons: [
      ...(suspended ? ['target-suspended'] : []),
      ...(location.source && !writable ? ['forbidden-target'] : []),
      ...(location.source && !redacted && !hasSource ? ['source-missing'] : []),
      ...(redacted ? ['source-not-readable'] : []),
    ],
    destructive,
  };
  const forMode = (action, mode) => (allowed(mode)
    ? { action, ...base }
    : {
      action, enabled: false, reasons: ['mode-not-allowed'], destructive: false,
    });
  return [
    forMode('copy', 'copy'),
    ...(location.modes.includes('translate') ? [forMode('translate', 'translate')] : []),
    {
      action: 'suspend', enabled: copied && writable, reasons: [], destructive: false,
    },
    {
      action: 'resume', enabled: suspended && writable, reasons: [], destructive: false,
    },
    {
      action: 'publish', enabled: target.exists, reasons: [], destructive: false,
    },
  ];
};

export function computeStatus({
  site, path, location, sourceRef, sourceLocation, target, source, redacted = false, job = null,
  publish = null,
  canWrite = null, now = Date.now(), lastCopy = null,
}) {
  const translate = isTranslateRelationship(location, sourceLocation);
  const meta = target.analysis?.meta ?? {};
  const { flags, reasons, customized } = evaluate({
    location, translate, target, source, redacted, job,
  });
  const baseline = translate ? (meta.translatesource || meta.hasBase) : meta.base;
  const relationState = relationOf({
    location,
    target,
    hasSource: Boolean(source?.exists),
    baseline,
    suspended: Boolean(meta.suspended),
  });
  const sync = SYNC_ORDER.find((value) => flags.has(value)) ?? 'unknown';
  const destructive = customized === true && location.conflictBehaviors[0] === 'overwrite';
  return {
    site,
    path,
    locationId: location.id,
    relationState,
    sync,
    customized,
    reasons,
    vendor: job?.vendor ?? null,
    lastCopy,
    publish: publish ?? { preview: 'unknown', live: 'unknown' },
    source: redacted || !sourceRef ? null : { site: sourceRef.site, path: sourceRef.path },
    job: job ? { ref: job.ref, state: job.state } : null,
    actions: actionsFor({
      location, relationState, target, source, redacted, writable: canWrite !== false, destructive,
    }),
    checkedAt: now,
    stale: false,
  };
}
