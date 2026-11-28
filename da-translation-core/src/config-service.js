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
import { fail, ok, issue } from './codes.js';
import { CONFIG_VERSION, normalizeRows } from './config.js';
import { parseSheet, serializeSheet, withTab } from './sheet.js';
import { buildModel } from './tree.js';
import { siteOf, LOCATIONS_FILE, TRANSLATION_FILE } from './paths.js';
import {
  parseTranslationSheet, toTranslationSheet, validateTables, checkTranslation, checkHealth,
} from './translation-config.js';

const JSON_TYPE = 'application/json';

const TRANSLATION_CODES = new Set([
  'translation-not-configured', 'connector-not-allowed', 'secret-missing',
  'translation-config-chain', 'translation-config-invalid-pointer', 'secret-key-retired',
]);

const metaVersion = (sheet) => {
  const row = (sheet?.tabs.meta ?? []).find((entry) => String(entry.key ?? '').trim() === 'version');
  return row ? Number(row.value) : CONFIG_VERSION;
};

export default function createConfigService({
  api, getManifests = async () => null, getHealth = async () => null,
}) {
  const sites = new Map();
  const translations = new Map();
  let discovered = null;

  async function readSheet(site, path) {
    const backend = await api.backend(site);
    const result = await backend.source.get({ site, path });
    if (result.status === 404) return { ok: true, exists: false, sheet: null, etag: null };
    if ([401, 403].includes(result.status)) {
      return { ok: false, forbidden: true, status: result.status };
    }
    if (!result.ok) return { ok: false, status: result.status };
    const sheet = parseSheet(result.text);
    if (!sheet) return { ok: false, malformed: true, status: result.status };
    return {
      ok: true, exists: true, sheet, etag: result.etag, lastModified: result.lastModified,
    };
  }

  function loadSite(site) {
    if (!sites.has(site)) {
      sites.set(site, readSheet(site, LOCATIONS_FILE).then((file) => {
        if (!file.ok) return { site, ...file, rows: null };
        const version = metaVersion(file.sheet);
        if (version !== CONFIG_VERSION) return { site, ...file, rows: null, badVersion: version };
        return { site, ...file, rows: file.sheet?.tabs.locations ?? [] };
      }));
    }
    return sites.get(site);
  }

  async function loadUpward(site, override) {
    const rowsBySite = {};
    const files = {};
    const queue = [site];
    while (queue.length) {
      const next = queue.shift();
      if (!(next in rowsBySite)) {
        const file = next === site && override ? { rows: override } : await loadSite(next);
        files[next] = file;
        rowsBySite[next] = file.rows;
        const model = buildModel({ sites: { [next]: file.rows } });
        model.locations.forEach((location) => {
          if (location.source) {
            const from = location.source.slice(0, location.source.indexOf(':'));
            if (!(from in rowsBySite) && !queue.includes(from)) queue.push(from);
          }
        });
      }
    }
    return { rowsBySite, files };
  }

  async function effectiveTranslation(site) {
    if (!translations.has(site)) {
      translations.set(site, (async () => {
        const own = await readSheet(site, TRANSLATION_FILE);
        if (!own.ok) {
          return {
            ok: false, unreadable: Boolean(own.forbidden), issues: [], status: own.status,
          };
        }
        const parsed = parseTranslationSheet(own.sheet);
        const issues = [];
        if (!parsed.pointer) {
          return {
            ok: true, scope: 'site', configSite: site, pointer: null, tables: parsed.tables, issues, etags: { own: own.etag },
          };
        }
        const fault = (code, message) => ({
          ok: false, issues: [issue('error', code, { site, message })],
        });
        if (parsed.pointer === site) return fault('translation-config-invalid-pointer', 'The pointer names the site itself.');
        if (parsed.ignoredTables) {
          issues.push(issue('warning', 'translation-config-pointer-ignored-tables', {
            site, message: 'The file has a pointer and its own tables; the tables are ignored.',
          }));
        }
        const shared = await readSheet(parsed.pointer, TRANSLATION_FILE);
        if (shared.forbidden) return { ok: false, unreadable: true, issues };
        if (!shared.ok) return { ok: false, issues, status: shared.status };
        if (!shared.exists) return fault('translation-config-invalid-pointer', `The pointer names ${parsed.pointer}, which has no translation config.`);
        const target = parseTranslationSheet(shared.sheet);
        if (target.pointer) return fault('translation-config-chain', `${parsed.pointer} also has a pointer.`);
        return {
          ok: true,
          scope: 'shared',
          configSite: parsed.pointer,
          pointer: parsed.pointer,
          tables: target.tables,
          issues,
          etags: { own: own.etag, shared: shared.etag },
        };
      })());
    }
    return translations.get(site);
  }

  async function checks(model, site) {
    const out = [];
    const effective = await effectiveTranslation(site);
    effective.issues?.filter((entry) => entry.level === 'warning').forEach((entry) => out.push(entry));
    const manifests = await getManifests();
    [...model.locations.values()]
      .filter((location) => location.site === site && location.valid && location.modes.includes('translate'))
      .forEach((location) => out.push(...checkTranslation({ location, effective, manifests })));
    const health = effective.ok ? await getHealth(effective.configSite) : null;
    if (health) {
      [...model.locations.values()]
        .filter((location) => location.site === site && location.valid && location.modes.includes('translate'))
        .forEach((location) => out.push(...checkHealth({ location, effective, health })));
    }
    return out;
  }

  function finish(model, extra, site) {
    const locations = [...model.locations.values()].filter((location) => location.site === site);
    const issues = [...model.issues.filter((entry) => entry.site === site), ...extra];
    const errors = issues.filter((entry) => entry.level === 'error' && entry.locationId);
    const blocked = new Set(errors.filter((entry) => TRANSLATION_CODES.has(entry.code))
      .map((entry) => entry.locationId));
    const invalid = new Set(errors.filter((entry) => !TRANSLATION_CODES.has(entry.code))
      .map((entry) => entry.locationId));
    locations.forEach((location) => {
      if (invalid.has(location.id)) location.valid = false;
      location.translateBlocked = blocked.has(location.id);
    });
    return { locations, issues };
  }

  async function modelFor(site, override) {
    const { rowsBySite, files } = await loadUpward(site, override);
    return { model: buildModel({ sites: rowsBySite }), files };
  }

  async function read(site) {
    const { model, files } = await modelFor(site);
    const own = files[site];
    if (!own.ok) {
      if (own.forbidden) return fail('config-invalid', `The config of ${site} can't be read by this user.`, { status: own.status });
      return fail('backend-error', `Reading the config of ${site} failed with status ${own.status ?? 0}`, { status: own.status });
    }
    if (own.badVersion !== undefined) return fail('config-invalid', `Unsupported config version ${own.badVersion}.`);
    const extra = await checks(model, site);
    return ok({
      rows: own.rows,
      etag: own.etag,
      meta: own.sheet?.tabs.meta ?? [],
      exists: own.exists,
      ...finish(model, extra, site),
      model,
    });
  }

  async function validate(site, rows) {
    const { model } = await modelFor(site, rows);
    const extra = await checks(model, site);
    return ok({ ...finish(model, extra, site), model });
  }

  async function write(site, rows, { etag } = {}) {
    const checked = await validate(site, rows);
    const errors = checked.issues.filter((entry) => entry.level === 'error');
    if (errors.length) return fail('config-invalid', 'The config has errors.', { issues: checked.issues });
    const backend = await api.backend(site);
    const access = await backend.permissions({ site, path: LOCATIONS_FILE });
    if (access.known && !access.write) return fail('no-config-write', 'No write access to the loc config.');
    const current = await readSheet(site, LOCATIONS_FILE);
    if (!current.ok) return fail('backend-error', `Reading the config of ${site} failed with status ${current.status ?? 0}`, { status: current.status });
    if ((current.etag ?? null) !== (etag ?? null)) return fail('config-conflict', 'The config changed since it was read.');
    const meta = (current.sheet?.tabs.meta ?? []).filter((row) => row.key !== 'version');
    const base = withTab(withTab(current.sheet, 'locations', normalizeRows(rows, { site })), 'meta', [{ key: 'version', value: String(CONFIG_VERSION) }, ...meta]);
    const result = await backend.source.put({
      site,
      path: LOCATIONS_FILE,
      body: serializeSheet(base),
      contentType: JSON_TYPE,
      ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }),
    });
    sites.delete(site);
    discovered = null;
    if (result.status === 412) return fail('config-conflict', 'The config changed since it was read.');
    if (result.status === 401 || result.status === 403) return fail('no-config-write', 'No write access to the loc config.');
    if (!result.ok) return fail('backend-error', `Writing the config failed with status ${result.status}`, { status: result.status });
    return ok({ etag: result.etag, issues: checked.issues });
  }

  async function discoverModel() {
    if (!discovered) {
      discovered = (async () => {
        const listed = await api.listSites();
        const names = listed.ok ? listed.sites : [];
        const rowsBySite = {};
        const queue = [...names];
        while (queue.length) {
          const next = queue.shift();
          if (!(next in rowsBySite)) {
            rowsBySite[next] = (await loadSite(next)).rows;
            buildModel({ sites: { [next]: rowsBySite[next] } }).locations.forEach((location) => {
              const from = location.source && siteOf(location.source);
              if (from && !(from in rowsBySite)) queue.push(from);
            });
          }
        }
        const partial = !listed.ok || Boolean(listed.partial);
        return { model: buildModel({ sites: rowsBySite }), partial };
      })();
    }
    return discovered;
  }

  async function tree(site) {
    if (site) {
      const upward = await modelFor(site);
      const full = await discoverModel();
      if (full.partial || !full.model.locations.size) {
        return { model: upward.model, partial: true };
      }
      return full;
    }
    return discoverModel();
  }

  async function readTranslation(site) {
    const effective = await effectiveTranslation(site);
    if (!effective.ok) {
      if (effective.unreadable) return fail('translation-config-unreadable', 'The translation config can\'t be read by this user.');
      const first = effective.issues[0];
      if (first) return fail('config-invalid', first.message, { issues: effective.issues });
      return fail('backend-error', `Reading the translation config failed with status ${effective.status ?? 0}`, { status: effective.status });
    }
    return ok(effective);
  }

  async function writeTranslation({ site }, tables, { etag } = {}) {
    const problems = validateTables(tables);
    if (tables?.use && String(tables.use).toLowerCase() === site) problems.push('use: a site can\'t point at itself');
    if (problems.length) return fail('config-invalid', problems.join('; '), { problems });
    const backend = await api.backend(site);
    const access = await backend.permissions({ site, path: TRANSLATION_FILE });
    if (access.known && !access.write) return fail('no-config-write', 'No write access to the translation config.');
    const result = await backend.source.put({
      site,
      path: TRANSLATION_FILE,
      body: serializeSheet(toTranslationSheet(tables)),
      contentType: JSON_TYPE,
      ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }),
    });
    translations.clear();
    if (result.status === 412) return fail('config-conflict', 'The translation config changed since it was read.');
    if (result.status === 401 || result.status === 403) return fail('no-config-write', 'No write access to the translation config.');
    if (!result.ok) return fail('backend-error', `Writing the translation config failed with status ${result.status}`, { status: result.status });
    return ok({ etag: result.etag });
  }

  const clear = () => {
    sites.clear();
    translations.clear();
    discovered = null;
  };

  return {
    readSheet,
    read,
    validate,
    write,
    tree,
    modelFor,
    readTranslation,
    writeTranslation,
    effectiveTranslation,
    clear,
  };
}
