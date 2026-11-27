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
import { md5 } from './md5.js';

export const DA_ADMIN = 'https://admin.da.live';
export const HLX_ADMIN = 'https://admin.hlx.page';
export const AEM_API = 'https://api.aem.live';

const CONTENT_TYPES = { html: 'text/html', json: 'application/json' };

export const contentTypeOf = (path) => CONTENT_TYPES[path.split('.').pop()] ?? 'application/octet-stream';

export const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

export function parseActions(header) {
  if (!header) return null;
  const actions = header.split('=').pop().split(',').map((action) => action.trim())
    .filter(Boolean);
  return { read: actions.includes('read'), write: actions.includes('write'), actions };
}

export const quotedMd5 = (buffer) => `"${md5(buffer)}"`;

export async function readBody(response) {
  const buffer = await response.arrayBuffer();
  return { buffer, text: new TextDecoder().decode(buffer) };
}

export const writeHeaders = ({
  contentType, ifMatch, ifNoneMatch,
}) => ({
  'content-type': contentType,
  ...(ifMatch ? { 'if-match': ifMatch } : {}),
  ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
});

export const toAemPath = (path) => {
  const stripped = path.replace(/\.html$/, '');
  if (stripped === '/index') return '/';
  return stripped.endsWith('/index') ? stripped.slice(0, -'index'.length) : stripped;
};

export function normalizeStatus(json, status) {
  const side = (info) => ({
    status: info?.status ?? null,
    lastModified: info?.lastModified ? Date.parse(info.lastModified) : null,
    permissions: Array.isArray(info?.permissions) ? info.permissions : null,
  });
  return { ok: true, status, preview: side(json?.preview), live: side(json?.live) };
}
