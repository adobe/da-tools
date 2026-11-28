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
import { fail, ok } from '../codes.js';
import { isIntegrity, isSafeUrl } from './child.js';
import {
  METHODS, MESSAGE_TYPES, MAX_STATE_BYTES, MAX_BODY_BYTES, MAX_LOG_BYTES, BROWSER_TIMEOUT_MS,
  entryLocation, hostMatches, byteLength, gatewayError, hostError, outcomeFor,
} from './protocol.js';

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

const usable = (manifest) => isObject(manifest) && typeof manifest.id === 'string'
  && typeof manifest.version === 'string' && typeof manifest.entry === 'string'
  && isIntegrity(manifest.integrity);

export default function createConnectorHost({
  org,
  gateway,
  fetch,
  rawFetch = globalThis.fetch?.bind(globalThis),
  runtime,
  devBaseUrl,
  timeoutMs = BROWSER_TIMEOUT_MS,
  manifestTtlMs = 60000,
  clock = Date.now,
  vendorSessions,
  log = () => {},
}) {
  const base = gateway.replace(/\/+$/, '');
  const sandboxes = new Map();
  let cached = null;

  async function loadManifests(force) {
    if (!force && cached && clock() - cached.at < manifestTtlMs) return cached.result;
    let result;
    try {
      const response = await fetch(`${base}/connectors`, { cache: 'no-store' });
      if (!response.ok) {
        result = fail('connector-unavailable', `The gateway answered ${response.status} for /connectors.`, { status: response.status });
      } else {
        const json = await response.json();
        const entries = Object.entries(json?.connectors ?? {})
          .filter(([, manifest]) => usable(manifest));
        result = ok({ connectors: Object.fromEntries(entries) });
      }
    } catch (error) {
      result = fail('connector-unavailable', `The gateway can't be reached: ${error.message}`);
    }
    if (result.ok) cached = { at: clock(), result };
    return result;
  }

  async function sandboxFor(manifest) {
    const key = `${manifest.id}@${manifest.version}#${manifest.integrity}`;
    if (sandboxes.has(key)) return sandboxes.get(key);
    sandboxes.forEach((entry, other) => {
      if (other.startsWith(`${manifest.id}@`) && other !== key) {
        entry.then((sandbox) => sandbox.kill(), () => {});
        sandboxes.delete(other);
      }
    });
    const location = entryLocation(manifest, { devBaseUrl });
    if (!location || !isSafeUrl(location.url) || !isSafeUrl(location.folder)) {
      throw new Error(`The manifest of ${manifest.id} has an unsafe entry.`);
    }
    const pending = runtime.createSandbox({
      manifest, url: location.url, folder: location.folder, integrity: manifest.integrity,
    });
    sandboxes.set(key, pending);
    pending.catch(() => sandboxes.delete(key));
    return pending;
  }

  const forget = (manifest) => {
    const key = `${manifest.id}@${manifest.version}#${manifest.integrity}`;
    const pending = sandboxes.get(key);
    sandboxes.delete(key);
    pending?.then((sandbox) => sandbox.kill(), () => {});
  };

  async function egress(message, context) {
    const {
      url, method = 'GET', headers = {}, body, bodyEncoding,
    } = message;
    if (typeof url !== 'string' || typeof method !== 'string' || !isObject(headers)
      || (body !== undefined && typeof body !== 'string')
      || (bodyEncoding !== undefined && bodyEncoding !== 'base64')) {
      return hostError('unsupported-message', 'The egress message is malformed.');
    }
    if (body && body.length > MAX_BODY_BYTES) return hostError('payload-too-large', 'The request body is over 10 MB.');
    const left = Math.max(0, context.deadline - clock());
    if (left === 0) return hostError('timeout', 'The call ran out of time.');
    const session = context.manifest.auth?.profile === 'user-session'
      ? (context.vendorSession ?? vendorSessions?.(context.manifest.id) ?? null) : null;
    if (context.manifest.auth?.profile === 'user-session' && !session) {
      return hostError('vendor-sign-in-required', 'Sign in to the vendor first.');
    }
    const payload = {
      connector: { id: context.manifest.id, version: context.manifest.version },
      scope: { org, site: context.scope.site, locations: context.scope.locations },
      request: {
        url,
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        ...(bodyEncoding ? { bodyEncoding } : {}),
      },
      deadlineMs: left,
      ...(session ? { vendorSession: session } : {}),
    };
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), left);
    try {
      const response = await fetch(`${base}/egress`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = await gatewayError(response);
        context.gatewayErrors.push({ ...error, outcome: outcomeFor(error.code) });
        return { error };
      }
      const json = await response.json();
      if (json.warnings?.length) context.warnings.push(...json.warnings);
      return {
        status: json.status,
        headers: json.headers ?? {},
        body: json.body,
        ...(json.bodyEncoding ? { bodyEncoding: json.bodyEncoding } : {}),
      };
    } catch (error) {
      return hostError(controller.signal.aborted ? 'timeout' : 'vendor-error', `The gateway call failed: ${error.message}`);
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  async function upload(message, context) {
    const { itemId, url, method = 'PUT', headers = {} } = message;
    let host;
    try {
      host = new URL(url).hostname;
    } catch {
      return hostError('unsupported-message', 'The upload URL is malformed.');
    }
    if (!url.startsWith('https://') || !hostMatches(host, context.manifest.signedUrlHosts)) {
      return hostError('egress-denied', 'The upload host is not in signedUrlHosts.');
    }
    const asset = await context.assets?.read(itemId);
    if (!asset) return hostError('not-found', `No bytes for item ${itemId}.`);
    try {
      const response = await rawFetch(url, {
        method,
        headers: { ...headers, ...(asset.contentType ? { 'content-type': asset.contentType } : {}) },
        body: asset.bytes,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      return { status: response.status, headers: Object.fromEntries(response.headers.entries()) };
    } catch (error) {
      return hostError('vendor-error', `The upload failed: ${error.message}`);
    }
  }

  function record(message, context) {
    const fits = message.data !== undefined && byteLength(message.data) <= MAX_LOG_BYTES;
    const data = fits ? message.data : undefined;
    log('connector-log', {
      connector: context.manifest.id, level: String(message.level ?? 'info'), message: String(message.message ?? '').slice(0, 500), data,
    });
    return {};
  }

  async function dispatch(message, context) {
    if (!isObject(message) || !MESSAGE_TYPES.includes(message.type)) {
      return hostError('unsupported-message', 'The message type is not supported.');
    }
    if (message.type === 'egress') return egress(message, context);
    if (message.type === 'upload') return upload(message, context);
    return record(message, context);
  }

  async function call({
    connector, method, input = {}, scope, vendorSession, assets, timeoutMs: limit = timeoutMs,
  }) {
    if (!METHODS.includes(method)) return fail('unsupported-message', `Unknown connector method ${method}.`);
    if (!scope?.site || !Array.isArray(scope.locations) || !scope.locations.length) {
      return fail('scope-required', 'A call needs the target site and at least one location.');
    }
    const loaded = await loadManifests();
    if (!loaded.ok) return loaded;
    const manifest = loaded.connectors[connector];
    if (!manifest) return fail('connector-unavailable', `The gateway has no connector ${connector}.`);
    const context = {
      manifest,
      scope,
      vendorSession,
      assets,
      warnings: [],
      gatewayErrors: [],
      deadline: clock() + limit,
    };
    let sandbox;
    try {
      sandbox = await sandboxFor(manifest);
    } catch (error) {
      log('sandbox-failed', { connector, message: error.message });
      return fail('connector-unavailable', `The connector ${connector} can't be loaded: ${error.message}`);
    }
    let timer;
    const expired = new Promise((resolve) => {
      timer = globalThis.setTimeout(() => resolve({ type: 'timeout' }), limit);
    });
    const outcome = await Promise.race([
      sandbox.call({ method, input, onMessage: (message) => dispatch(message, context) }),
      expired,
    ]);
    globalThis.clearTimeout(timer);
    if (outcome.type === 'timeout') {
      forget(manifest);
      return fail('timeout', `The ${method} call took longer than ${limit} ms.`);
    }
    if (outcome.type === 'error') {
      if (outcome.message === 'killed') return fail('timeout', 'The connector was stopped.');
      return fail(outcome.unsupported ? 'not-implemented' : 'vendor-error', outcome.message);
    }
    const { result } = outcome;
    if (isObject(result) && result.error) {
      return {
        ok: false,
        error: result.error,
        warnings: context.warnings,
        gatewayErrors: context.gatewayErrors,
      };
    }
    const oversized = isObject(result) && result.state !== undefined
      && byteLength(result.state) > MAX_STATE_BYTES;
    if (oversized) {
      return fail('payload-too-large', 'The connector state is over 64 KB.');
    }
    return ok({ result, warnings: context.warnings, gatewayErrors: context.gatewayErrors });
  }

  const dispose = () => {
    sandboxes.forEach((pending) => pending.then((sandbox) => sandbox.kill(), () => {}));
    sandboxes.clear();
  };

  return {
    manifests: (force = false) => loadManifests(force), call, dispose,
  };
}
