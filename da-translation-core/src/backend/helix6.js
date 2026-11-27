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
import {
  AEM_API, encodePath, writeHeaders, toAemPath, normalizeStatus,
} from './http.js';

const FOLDER = 'application/folder';

const dateOf = (response) => {
  const value = response.headers.get('date');
  return value ? Date.parse(value) : null;
};

const lastModifiedOf = (response) => {
  const value = response.headers.get('last-modified');
  return value ? Date.parse(value) : null;
};

export default function createHelix6({ org, fetch, aemApi = AEM_API }) {
  const siteUrl = (site) => `${aemApi}/${org}/sites/${site}`;
  const sourceUrl = (site, path) => `${siteUrl(site)}/source${encodePath(path)}`;
  const aemUrl = (route, site, path) => `${siteUrl(site)}/${route}${encodePath(toAemPath(path))}`;

  const meta = (response) => ({
    ok: response.ok,
    status: response.status,
    exists: response.ok,
    etag: response.headers.get('etag'),
    lastModified: lastModifiedOf(response),
    date: dateOf(response),
    actions: null,
  });

  async function get({ site, path }) {
    const response = await fetch(sourceUrl(site, path), { cache: 'no-store' });
    return { ...meta(response), text: response.ok ? await response.text() : null };
  }

  async function stat({ site, path }) {
    const response = await fetch(sourceUrl(site, path), { method: 'HEAD', cache: 'no-store' });
    return meta(response);
  }

  async function put({
    site, path, body, contentType, ifMatch, ifNoneMatch,
  }) {
    const response = await fetch(sourceUrl(site, path), {
      method: 'PUT',
      headers: writeHeaders({ contentType, ifMatch, ifNoneMatch }),
      body,
    });
    return {
      ok: response.ok, status: response.status, etag: response.headers.get('etag'), date: dateOf(response),
    };
  }

  async function remove({ site, path }) {
    const response = await fetch(sourceUrl(site, path), { method: 'DELETE' });
    return { ok: response.ok, status: response.status };
  }

  async function list({ site, path }) {
    const folder = path === '/' ? '' : path.replace(/\/$/, '');
    const response = await fetch(`${sourceUrl(site, folder)}/`, { cache: 'no-store' });
    if (!response.ok) return { ok: false, status: response.status, items: [] };
    const entries = await response.json();
    const items = (Array.isArray(entries) ? entries : [])
      .filter((entry) => entry?.name)
      .map((entry) => {
        const isFolder = entry['content-type'] === FOLDER || entry.name.endsWith('/');
        const name = entry.name.replace(/\/$/, '');
        return {
          path: `${folder}/${name}`,
          name,
          isFolder,
          lastModified: entry['last-modified'] ? Date.parse(entry['last-modified']) : null,
        };
      });
    return { ok: true, status: 200, items };
  }

  async function status({ site, path }) {
    const response = await fetch(`${siteUrl(site)}/status${encodePath(toAemPath(path))}`, { cache: 'no-store' });
    if (!response.ok) return { ok: false, status: response.status };
    return normalizeStatus(await response.json(), response.status);
  }

  async function permissions({ site, path }) {
    const result = await status({ site, path });
    if (result.status === 403) return { known: true, read: false, write: false };
    const granted = result.preview?.permissions;
    if (!result.ok || !granted) return { known: false };
    return { known: true, read: granted.includes('read'), write: granted.includes('write') };
  }

  const aem = {
    status,
    async preview({ site, path }) {
      const response = await fetch(aemUrl('preview', site, path), { method: 'POST' });
      return { ok: response.ok, status: response.status };
    },
    async publish({ site, path }) {
      const response = await fetch(aemUrl('live', site, path), { method: 'POST' });
      return { ok: response.ok, status: response.status };
    },
  };

  return {
    kind: 'helix6',
    source: {
      get, stat, put, delete: remove, list,
    },
    permissions,
    aem,
  };
}
