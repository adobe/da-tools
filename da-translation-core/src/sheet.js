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
const toRows = (tab) => (Array.isArray(tab?.data) ? tab.data : []);

export function parseSheet(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object') return null;
  if (Array.isArray(json.data)) {
    return { names: ['data'], tabs: { data: toRows(json) }, single: true };
  }
  const names = Array.isArray(json[':names'])
    ? json[':names'].filter((name) => json[name] && typeof json[name] === 'object')
    : Object.keys(json).filter((key) => !key.startsWith(':') && Array.isArray(json[key]?.data));
  return {
    names,
    tabs: Object.fromEntries(names.map((name) => [name, toRows(json[name])])),
    single: false,
  };
}

const cell = (value) => {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
};

const stringify = (row) => Object.fromEntries(Object.entries(row)
  .map(([key, value]) => [key, cell(value)]));

export function serializeSheet({ names, tabs }) {
  const json = { ':names': names, ':version': 3, ':type': 'multi-sheet' };
  names.forEach((name) => {
    const data = (tabs[name] ?? []).map(stringify);
    json[name] = {
      total: data.length, limit: data.length, offset: 0, data,
    };
  });
  return JSON.stringify(json);
}

export function withTab(sheet, name, rows) {
  const names = sheet?.names?.includes(name) ? sheet.names : [...(sheet?.names ?? []), name];
  return { names, tabs: { ...(sheet?.tabs ?? {}), [name]: rows } };
}
