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
import createHelix5 from './helix5.js';
import createHelix6 from './helix6.js';
import {
  DA_ADMIN, HLX_ADMIN, AEM_API,
} from './http.js';

const UPGRADE_HEADER = 'x-api-upgrade-available';

const siteName = (name) => String(name ?? '').replace(/\/$/, '');

const visible = (name) => name && !name.startsWith('.');

export default function createApi({
  org, fetch, hlx6, daAdmin = DA_ADMIN, hlxAdmin = HLX_ADMIN, aemApi = AEM_API,
}) {
  const backends = new Map();

  const detect = hlx6 ?? (async (site) => {
    const response = await fetch(`${hlxAdmin}/ping/${org}/${site}`);
    return response.headers.get(UPGRADE_HEADER) !== null;
  });

  const create = async (site) => (await detect(site)
    ? createHelix6({ org, fetch, aemApi })
    : createHelix5({
      org, fetch, daAdmin, hlxAdmin,
    }));

  const backend = (site) => {
    if (!backends.has(site)) {
      const pending = create(site);
      backends.set(site, pending);
      pending.catch(() => backends.delete(site));
    }
    return backends.get(site);
  };

  async function listLegacy() {
    const names = [];
    let token = null;
    do {
      const response = await fetch(`${daAdmin}/list/${org}`, {
        cache: 'no-store', headers: token ? { 'da-continuation-token': token } : {},
      });
      if (!response.ok) return { ok: false, status: response.status, names };
      (await response.json()).forEach((item) => names.push(siteName(item.name)));
      token = response.headers.get('da-continuation-token');
    } while (token);
    return { ok: true, status: 200, names };
  }

  async function listSources() {
    const response = await fetch(`${aemApi}/${org}/source/`, { cache: 'no-store' });
    if (!response.ok) return { ok: false, status: response.status, names: [] };
    const entries = await response.json();
    return {
      ok: true,
      status: 200,
      names: (Array.isArray(entries) ? entries : []).map((entry) => siteName(entry.name)),
    };
  }

  async function listSites() {
    const results = await Promise.allSettled([listLegacy(), listSources()]);
    const answers = results.filter((one) => one.status === 'fulfilled').map((one) => one.value);
    const good = answers.filter((answer) => answer.ok);
    if (!good.length) {
      return { ok: false, status: answers.find((answer) => answer.status)?.status ?? 0, sites: [] };
    }
    const sites = [...new Set(good.flatMap((answer) => answer.names).filter(visible))];
    return {
      ok: true, status: 200, partial: good.length < 2, sites,
    };
  }

  async function orgStat(path) {
    const response = await fetch(`${daAdmin}/source/${org}${path}`, { method: 'HEAD', cache: 'no-store' });
    return { ok: response.ok, status: response.status, exists: response.ok };
  }

  return { backend, listSites, orgStat };
}
