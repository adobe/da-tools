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
export const SITE_PATTERN = /^[a-z0-9-]+$/;

export const toId = (site, path) => `${site}:${path}`;

export const siteOf = (id) => id.slice(0, id.indexOf(':'));

export const pathOf = (id) => id.slice(id.indexOf(':') + 1);

export const isHidden = (path) => path.split('/').some((segment) => segment.startsWith('.'));

export function normalizePath(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '/';
  const stripped = `/${value.replace(/^\/+/, '')}`.replace(/\/+$/, '');
  if (!stripped) return '/';
  const segments = stripped.slice(1).split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..'
    || segment.startsWith('.') || /[\s\\?#]/.test(segment))) return null;
  return stripped;
}

export const contains = (folder, path) => folder === '/'
  || path === folder
  || path.startsWith(`${folder}/`);

export const relativePath = (folder, path) => {
  if (folder === '/') return path === '/' ? '' : path;
  return path.slice(folder.length);
};

export const joinPath = (folder, rel) => {
  if (folder === '/') return rel || '/';
  return `${folder}${rel}`;
};

export const LOCATIONS_FILE = '/.da/loc/config/locations.json';
export const TRANSLATION_FILE = '/.da/loc/config/translation.json';

export const indexPath = (locationPath) => `/.da/loc/index${locationPath === '/' ? '' : locationPath}/index.json`;
