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
import { LOCATIONS_FILE } from './paths.js';

export const OLD_CONFIG = '/.da/translate.json';
export const OLD_ACTIVE = '/.da/translation/active';
const MARKER = 'migratedfrom';

export default function createLegacyDetector({ api, config }) {
  async function detect(site) {
    const backend = await api.backend(site);
    const [old, orgOld, active, file, access] = await Promise.all([
      backend.source.stat({ site, path: OLD_CONFIG }),
      api.orgStat ? api.orgStat(OLD_CONFIG) : { ok: false, status: 404, exists: false },
      backend.source.list({ site, path: OLD_ACTIVE }),
      config.readSheet(site, LOCATIONS_FILE),
      backend.permissions({ site, path: LOCATIONS_FILE }),
    ]);
    const readable = (result) => result.ok || result.status === 404;
    const unreadable = !readable(old) || !readable(orgOld) || !readable(active) || !readable(file);
    const sources = [...(old.exists ? ['loc-site'] : []), ...(orgOld.exists && !old.exists ? ['loc-org'] : [])];
    const activeProjects = (active.items ?? []).filter((item) => !item.isFolder)
      .map((item) => item.path);
    const migrated = (file.sheet?.tabs.meta ?? [])
      .some((row) => String(row.key ?? '').trim().toLowerCase() === MARKER && String(row.value ?? '').trim());
    const blockers = [
      ...(activeProjects.length ? ['active-loc-projects'] : []),
      ...(access.known && !access.write ? ['no-config-write'] : []),
      ...(migrated ? ['already-migrated'] : []),
    ];
    return {
      legacy: sources.length > 0, sources, activeProjects, blockers, migrated, unreadable,
    };
  }

  return { detect };
}
