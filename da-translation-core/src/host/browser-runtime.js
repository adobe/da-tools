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
import { buildCsp, buildSrcdoc, inlineScripts } from './child.js';

const LOAD_TIMEOUT_MS = 10000;

async function hashOf(crypto, text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

export default function createBrowserRuntime({ document, loadTimeoutMs = LOAD_TIMEOUT_MS }) {
  const view = document.defaultView;

  async function createSandbox({ url, folder, integrity }) {
    const scripts = inlineScripts({ url, integrity });
    const hashes = await Promise.all(scripts.map((text) => hashOf(view.crypto, text)));
    const csp = buildCsp({ folder, hashes });
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.hidden = true;
    const channel = new view.MessageChannel();
    const pending = new Map();
    let counter = 0;

    const ready = new Promise((resolve, reject) => {
      const wait = {};
      const stop = () => {
        view.clearTimeout(wait.timer);
        view.removeEventListener('message', wait.listen);
      };
      wait.listen = (event) => {
        if (event.source !== frame.contentWindow) return;
        const type = event.data?.type;
        if (type !== 'ready' && type !== 'load-error') return;
        stop();
        if (type === 'ready') resolve();
        else reject(new Error('The connector failed to load or failed its integrity check.'));
      };
      wait.timer = view.setTimeout(() => {
        stop();
        reject(new Error('The connector did not start in time.'));
      }, loadTimeoutMs);
      view.addEventListener('message', wait.listen);
    });

    frame.srcdoc = buildSrcdoc({ url, integrity, csp });
    document.body.append(frame);

    const kill = () => {
      channel.port1.close();
      frame.remove();
      pending.forEach(({ resolve }) => resolve({ type: 'error', message: 'killed' }));
      pending.clear();
    };

    try {
      await ready;
    } catch (error) {
      kill();
      throw error;
    }

    channel.port1.onmessage = async ({ data }) => {
      if (data.type === 'message') {
        const entry = pending.get(data.cid);
        const result = entry ? await entry.onMessage(data.message) : { error: { code: 'unsupported-message', message: 'No call is waiting.' } };
        channel.port1.postMessage({ type: 'reply', rid: data.rid, result });
        return;
      }
      if (data.type === 'result' || data.type === 'error') {
        pending.get(data.id)?.resolve(data);
        pending.delete(data.id);
      }
    };
    frame.contentWindow.postMessage({ type: 'init' }, '*', [channel.port2]);

    return {
      call: ({ method, input, onMessage }) => new Promise((resolve) => {
        counter += 1;
        pending.set(counter, { resolve, onMessage });
        channel.port1.postMessage({
          type: 'call', id: counter, method, input,
        });
      }),
      kill,
    };
  }

  return { createSandbox };
}
