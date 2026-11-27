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
export const CDN_BASE = 'https://cdn.jsdelivr.net/npm';
export const MESSAGE_TYPES = Object.freeze(['egress', 'upload', 'log']);
export const METHODS = Object.freeze(['languages', 'submit', 'reconcile', 'status', 'fetch', 'cancel']);
export const MAX_STATE_BYTES = 64 * 1024;
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
export const MAX_LOG_BYTES = 2048;
export const BROWSER_TIMEOUT_MS = 30000;

const ID = /^[a-z0-9][a-z0-9-]*$/;
const VERSION = /^[0-9A-Za-z.+-]+$/;
const ENTRY = /^[A-Za-z0-9._-]+$/;

export function entryLocation(manifest, { devBaseUrl } = {}) {
  const { id, version, entry } = manifest;
  if (!ID.test(id ?? '') || !VERSION.test(version ?? '') || !ENTRY.test(entry ?? '')) return null;
  let url;
  if (devBaseUrl) {
    url = devBaseUrl.includes('{')
      ? devBaseUrl.replace('{id}', id).replace('{version}', version).replace('{entry}', entry)
      : `${devBaseUrl.replace(/\/+$/, '')}/${id}/${version}/${entry}`;
  } else {
    url = `${CDN_BASE}/@adobe/aem-translation-connector-${id}@${version}/dist/${entry}`;
  }
  const folder = devBaseUrl
    ? url.slice(0, url.lastIndexOf('/') + 1)
    : `${CDN_BASE}/@adobe/aem-translation-connector-${id}@${version}/`;
  return { url, folder };
}

export function hostMatches(host, patterns = []) {
  return patterns.some((pattern) => {
    if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
    return host === pattern;
  });
}

export const byteLength = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

export const GATEWAY_OUTCOMES = Object.freeze({
  'forbidden-target': { state: 'forbidden', reason: 'forbidden-target' },
  'connector-not-allowed': { state: 'blocked', reason: 'connector-not-allowed' },
  'connector-disabled': { state: 'blocked', reason: 'connector-disabled' },
  'egress-denied': { state: 'failed', reason: 'egress-denied' },
  'translation-config-unreadable': { state: 'blocked', reason: 'translation-config-unreadable' },
  'secret-missing': { state: 'blocked', reason: 'secret-missing' },
  'secret-key-retired': { state: 'blocked', reason: 'secret-key-retired' },
  'payload-too-large': { state: 'failed', reason: 'payload-too-large' },
  'vendor-sign-in-required': { state: 'blocked', reason: 'vendor-sign-in-required' },
  'translation-config-invalid': { state: 'blocked', reason: 'translation-config-invalid' },
  'scope-invalid': { state: 'blocked', reason: 'scope-invalid' },
  'secret-invalid': { state: 'blocked', reason: 'secret-invalid' },
  'invalid-request': { state: 'failed', reason: 'invalid-request' },
  'auth-profile-unsupported': { state: 'failed', reason: 'auth-profile-unsupported' },
  'backend-error': { state: null, reason: 'backend-error' },
  unauthenticated: { state: null, reason: 'unauthenticated' },
  'rate-limited': { state: null, reason: 'rate-limited' },
  'vendor-unreachable': { state: 'failed', reason: 'vendor-error' },
  'vendor-timeout': { state: 'failed', reason: 'vendor-error' },
});

export const outcomeFor = (code) => GATEWAY_OUTCOMES[code] ?? null;

const STATUS_CODES = {
  401: 'unauthenticated',
  413: 'payload-too-large',
  429: 'rate-limited',
  502: 'vendor-unreachable',
  504: 'vendor-timeout',
};

export async function gatewayError(response) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const detail = body?.error && typeof body.error === 'object' ? body.error : body;
  const code = detail?.code ?? (typeof body?.error === 'string' ? body.error : null)
    ?? STATUS_CODES[response.status] ?? 'vendor-error';
  const retry = Number(response.headers.get('retry-after'));
  return {
    code,
    message: detail?.message ?? `The gateway answered ${response.status}.`,
    status: response.status,
    ...(Number.isFinite(retry) && response.headers.get('retry-after') ? { retryAfter: retry } : {}),
  };
}

export const hostError = (code, message) => ({ error: { code, message } });
