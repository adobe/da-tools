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
import { issue } from './codes.js';
import { parseLanguage, languageLabel } from './language.js';
import {
  SITE_PATTERN, toId, normalizePath,
} from './paths.js';

export const MODES = ['copy', 'translate'];
export const CONFLICT_BEHAVIORS = ['smart-overwrite', 'merge', 'overwrite', 'create-only'];
export const MAX_DEPTH = 5;
export const CONFIG_VERSION = 1;

const FIELDS = ['path', 'language', 'label', 'level', 'source', 'modes', 'conflictBehaviors'];
const HEADERS = Object.fromEntries(FIELDS.map((field) => [field.toLowerCase(), field]));

const squash = (header) => header.toLowerCase().replace(/[\s_-]/g, '');

export function normalizeRow(raw, unknown) {
  return Object.entries(raw ?? {}).reduce((fields, [key, value]) => {
    const field = HEADERS[squash(key)];
    if (field) fields[field] = String(value ?? '').trim();
    else if (unknown) unknown.add(key);
    return fields;
  }, {});
}

export function parseSource(raw, site) {
  const value = String(raw ?? '').trim();
  if (value.startsWith('/')) {
    const path = normalizePath(value);
    return path ? { id: toId(site, path) } : { invalid: 'source' };
  }
  const colon = value.indexOf(':');
  if (colon <= 0) return { invalid: 'source' };
  const sourceSite = value.slice(0, colon).trim().toLowerCase();
  if (!SITE_PATTERN.test(sourceSite)) return { invalid: 'site' };
  const path = normalizePath(value.slice(colon + 1));
  return path ? { id: toId(sourceSite, path) } : { invalid: 'source' };
}

const toList = (value) => [...new Set(String(value ?? '')
  .split(',')
  .map((item) => item.trim().toLowerCase())
  .filter(Boolean))];

function listField(fields, field, allowed, fallback, fail) {
  const values = toList(fields[field]);
  if (!values.length) return [...fallback];
  const unknown = values.filter((value) => !allowed.includes(value));
  if (unknown.length) {
    fail(field === 'modes' ? 'invalid-modes' : 'invalid-conflict-behavior', field, `Unknown ${field}: ${unknown.join(', ')}.`);
  }
  return values.filter((value) => allowed.includes(value));
}

function parseRow(fields, { site, index }, report) {
  const rowContext = { site, row: index };
  const path = normalizePath(fields.path);
  if (!path) {
    report(issue('error', 'invalid-path', {
      ...rowContext, field: 'path', message: `Invalid path "${fields.path}".`,
    }));
    return null;
  }
  const id = toId(site, path);
  const fail = (code, field, message, level = 'error') => report(issue(level, code, {
    ...rowContext, field, locationId: id, message,
  }));

  const language = parseLanguage(fields.language);
  if (!language) fail('invalid-language', 'language', `Invalid language "${fields.language ?? ''}".`);
  const tag = language?.tag ?? (fields.language ?? '');

  const location = {
    id,
    site,
    path,
    language: tag,
    label: fields.label || (language ? languageLabel(tag) : id),
    level: fields.level ?? '',
    source: null,
    modes: [],
    conflictBehaviors: [],
    valid: true,
    resolved: true,
  };

  if (!fields.source) {
    if (fields.modes || fields.conflictBehaviors) {
      fail('root-has-relationship-settings', fields.modes ? 'modes' : 'conflictBehaviors', 'A root location sets modes or conflict behaviors; they are ignored.', 'warning');
    }
    return location;
  }

  const source = parseSource(fields.source, site);
  if (source.invalid === 'site') {
    report(issue('error', 'invalid-site', {
      ...rowContext, field: 'source', message: `Invalid source site in "${fields.source}".`,
    }));
    return null;
  }
  if (source.invalid) fail('invalid-source', 'source', `Invalid source "${fields.source}". Use "site:/path" or "/path".`);
  location.source = source.id ?? null;
  location.modes = listField(fields, 'modes', MODES, ['copy'], fail);
  location.conflictBehaviors = listField(fields, 'conflictBehaviors', CONFLICT_BEHAVIORS, ['smart-overwrite'], fail);
  return location;
}

export function parseLocations(rows, { site }) {
  const issues = [];
  const report = (entry) => issues.push(entry);
  const locations = new Map();
  const unknown = new Set();
  (rows ?? []).forEach((raw, index) => {
    const fields = normalizeRow(raw, unknown);
    if (!Object.values(fields).some(Boolean)) return;
    const location = parseRow(fields, { site, index }, report);
    if (!location) return;
    if (locations.has(location.id)) {
      report(issue('error', 'duplicate-location', {
        site, row: index, locationId: location.id, message: `Location ${location.id} is defined more than once.`,
      }));
      return;
    }
    locations.set(location.id, location);
  });
  unknown.forEach((header) => report(issue('warning', 'unknown-column', {
    site, row: null, field: header, message: `Unknown column "${header}".`,
  })));
  return { locations, issues };
}

export const ownErrorIds = (issues) => new Set(issues
  .filter((entry) => entry.level === 'error' && entry.locationId)
  .map((entry) => entry.locationId));

const normalizeSourceCell = (raw, site) => {
  const source = parseSource(raw, site);
  if (!source.id) return raw;
  const at = source.id.indexOf(':');
  return source.id.slice(0, at) === site ? source.id.slice(at + 1) : source.id;
};

export function normalizeRows(rows, { site }) {
  return (rows ?? []).map((raw) => {
    const known = {};
    const extra = {};
    Object.entries(raw ?? {}).forEach(([key, value]) => {
      const field = HEADERS[squash(key)];
      if (field) known[field] = String(value ?? '').trim();
      else extra[key] = value;
    });
    if (!Object.values(known).some(Boolean) && !Object.keys(extra).length) return null;
    const out = {};
    if ('path' in known || Object.values(known).some(Boolean)) out.path = normalizePath(known.path) ?? known.path ?? '';
    if (known.language) out.language = parseLanguage(known.language)?.tag ?? known.language;
    if (known.label) out.label = known.label;
    if (known.level) out.level = known.level;
    if (known.source) out.source = normalizeSourceCell(known.source, site);
    if (known.modes) out.modes = toList(known.modes).join(',');
    if (known.conflictBehaviors) out.conflictBehaviors = toList(known.conflictBehaviors).join(',');
    return { ...out, ...extra };
  }).filter(Boolean);
}
