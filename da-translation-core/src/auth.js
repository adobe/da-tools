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
import { DA_ADMIN, HLX_ADMIN, AEM_API } from './backend/http.js';

const PRIVILEGED = [HLX_ADMIN, AEM_API];

export function fetchFromToken(token, {
  fetch = globalThis.fetch?.bind(globalThis), origins = [DA_ADMIN, HLX_ADMIN, AEM_API], gateway,
} = {}) {
  const allowed = new Set([...origins, ...(gateway ? [new URL(gateway).origin] : [])]);
  const privileged = new Set(PRIVILEGED);
  return (url, init = {}) => {
    const { origin } = new URL(typeof url === 'string' ? url : url.url);
    if (!allowed.has(origin)) return fetch(url, init);
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    if (privileged.has(origin)) headers.set('x-content-source-authorization', `Bearer ${token}`);
    return fetch(url, { ...init, headers });
  };
}

export const fetchFromSdk = (actions) => (url, init) => actions.daFetch(url, init);
