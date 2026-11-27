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
import { SITE_PATTERN } from './paths.js';
import { parseLanguage } from './language.js';

export const TABLES = {
  connectors: ['id'],
  routing: ['language', 'connector'],
  options: ['connector', 'key', 'value'],
  credentials: ['connector', 'field', 'sealed'],
  context: ['connector', 'name', 'path'],
  'dnt-content-rules': ['content'],
  'dnt-sheet-rules': ['pattern', 'action'],
  'custom-doc-rules': ['block', 'rule'],
};

const clean = (value) => {
  if (value && typeof value === 'object') return JSON.stringify(value);
  return String(value ?? '').trim();
};

const lookup = (row, column) => {
  const key = Object.keys(row ?? {}).find((name) => name.toLowerCase().replace(/[\s_-]/g, '') === column.toLowerCase());
  return key === undefined ? '' : row[key];
};

const pick = (rows, columns) => (rows ?? []).map((row) => Object.fromEntries(columns
  .map((column) => [column, clean(lookup(row, column))])))
  .filter((row) => Object.values(row).some(Boolean));

export function parseTranslationSheet(sheet) {
  if (!sheet) return { pointer: null, tables: {}, ignoredTables: false };
  const use = pick(sheet.tabs.use, ['site'])[0]?.site?.toLowerCase() ?? null;
  const tables = Object.fromEntries(Object.entries(TABLES)
    .map(([name, columns]) => [name, pick(sheet.tabs[name], columns)]));
  const ignoredTables = Boolean(use) && Object.values(tables).some((rows) => rows.length);
  return {
    pointer: use,
    tables: use ? {} : tables,
    ignoredTables,
  };
}

const normalizers = {
  routing: (row) => ({
    ...row, language: row.language === '*' ? '*' : (parseLanguage(row.language)?.tag ?? row.language),
  }),
  context: (row) => ({ ...row, path: row.path && !row.path.startsWith('/') ? `/${row.path}` : row.path }),
};

export function toTranslationSheet({ use, ...tables }) {
  if (use) return { names: ['use'], tabs: { use: [{ site: String(use).trim().toLowerCase() }] } };
  const tabs = Object.fromEntries(Object.entries(TABLES)
    .map(([name, columns]) => [
      name, pick(tables[name], columns).map(normalizers[name] ?? ((row) => row)),
    ]));
  const names = Object.keys(TABLES).filter((name) => tabs[name].length);
  return { names: names.length ? names : ['connectors'], tabs };
}

export function validateTables(input) {
  const problems = [];
  const { use, ...tables } = input ?? {};
  if (use !== undefined && !SITE_PATTERN.test(String(use).toLowerCase())) problems.push('use: invalid site name');
  Object.keys(tables).forEach((name) => {
    if (!TABLES[name]) problems.push(`unknown table ${name}`);
  });
  return problems;
}

export function routingFor(tables, language) {
  const rows = tables.routing ?? [];
  const parsed = parseLanguage(language);
  const exact = rows.find((row) => parseLanguage(row.language)?.tag === parsed?.tag);
  const base = rows.find((row) => parseLanguage(row.language)?.tag === parsed?.base);
  return exact ?? base ?? rows.find((row) => row.language === '*') ?? null;
}

export function checkTranslation({
  location, effective, manifests,
}) {
  const base = { site: location.site, locationId: location.id, field: 'modes' };
  const out = [];
  if (!effective.ok) {
    if (effective.unreadable) {
      out.push(issue('warning', 'translation-config-unreadable', {
        ...base, message: 'The translation config can\'t be read by this user.',
      }));
    }
    effective.issues.filter((entry) => entry.level === 'error').forEach((entry) => out.push({
      ...entry, ...base,
    }));
    return out;
  }
  const route = routingFor(effective.tables, location.language);
  if (!route) {
    out.push(issue('error', 'translation-not-configured', {
      ...base, message: `No routing row covers ${location.language}.`,
    }));
    return out;
  }
  const allowed = (effective.tables.connectors ?? []).some((row) => row.id === route.connector);
  if (!allowed) {
    out.push(issue('error', 'connector-not-allowed', {
      ...base, message: `Connector ${route.connector} is not on the allowlist.`,
    }));
    return out;
  }
  const manifest = manifests?.[route.connector];
  if (manifest) {
    const set = new Set((effective.tables.credentials ?? [])
      .filter((row) => row.connector === route.connector && row.sealed).map((row) => row.field));
    (manifest.credentials ?? []).filter((field) => field.required && !set.has(field.name))
      .forEach((field) => out.push(issue('error', 'secret-missing', {
        ...base, message: `Connector ${route.connector} needs the credential ${field.name}.`,
      })));
  }
  return out;
}

export function checkHealth({ location, effective, health }) {
  const route = routingFor(effective.tables, location.language);
  const fields = health.connectors?.[route?.connector] ?? {};
  const base = { site: location.site, locationId: location.id, field: 'modes' };
  const out = [];
  Object.entries(fields).forEach(([name, field]) => {
    if (field?.keyRetired) {
      out.push(issue('error', 'secret-key-retired', {
        ...base, message: `The credential ${name} was sealed with a retired key.`,
      }));
    } else if (field?.retireDate) {
      out.push(issue('warning', 'secret-key-deprecated', {
        ...base, message: `The credential ${name} uses a key retired on ${field.retireDate}.`,
      }));
    }
  });
  return out;
}
