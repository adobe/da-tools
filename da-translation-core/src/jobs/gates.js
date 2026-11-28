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
import { fail } from '../codes.js';

export const orgAllowed = (allowlist, org) => allowlist === '*' || (Array.isArray(allowlist) && allowlist.includes(org));

export default function createGates({ org, allowlist, legacy }) {
  const orgGate = () => (orgAllowed(allowlist, org)
    ? null : fail('org-not-allowed', `The org ${org} is not enabled for planning.`));

  async function site(name) {
    let found;
    try {
      found = await legacy.detect(name);
    } catch (error) {
      return fail('backend-error', `The old loc config of ${name} could not be checked: ${error.message}`);
    }
    if (found.unreadable) {
      return fail('backend-error', `The old loc config of ${name} could not be read.`, { site: name });
    }
    if (found.legacy && !found.migrated) {
      return fail('legacy-config-not-migrated', `The site ${name} has the old loc config and is not migrated.`, { site: name });
    }
    return null;
  }

  async function check(sites) {
    const blocked = orgGate();
    if (blocked) return blocked;
    const results = await Promise.all([...new Set(sites)].map(site));
    return results.find(Boolean) ?? null;
  }

  return { orgGate, site, check };
}
