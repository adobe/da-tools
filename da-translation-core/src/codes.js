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
export const CODES = Object.freeze([
  'exists', 'forbidden-target', 'forbidden-source', 'mode-not-allowed',
  'conflict-behavior-not-allowed', 'source-missing', 'target-suspended', 'source-not-readable',
  'pending-review', 'source-pending-review', 'translating', 'translate-not-requested',
  'connector-unavailable', 'connector-disabled', 'connector-not-allowed', 'egress-denied',
  'scope-required', 'rate-limited', 'secret-missing', 'secret-key-retired',
  'translation-config-unreadable', 'secret-key-deprecated', 'job-in-flight', 'parent-failed',
  'advancer-forbidden', 'needs-confirmation', 'stale-plan', 'config-invalid', 'config-conflict',
  'backend-error', 'cancelled', 'config-changed', 'no-loc-write', 'translation-baseline-missing',
  'agent-overwrite-not-allowed', 'submission-uncertain', 'vendor-sign-in-required',
  'asset-too-large', 'context-missing', 'forbidden-publish', 'active-loc-projects',
  'no-config-write', 'no-config-site-write', 'already-migrated', 'msm-site',
  'locale-language-unknown', 'unauthenticated', 'payload-too-large', 'timeout',
  'unsupported-message', 'not-implemented', 'org-not-allowed', 'legacy-config-not-migrated',
]);

export const ok = (data = {}) => ({ ok: true, ...data });

export const fail = (code, message, details) => ({
  ok: false,
  error: { code, message, ...(details === undefined ? {} : { details }) },
});

export const backendError = (what, response) => fail(
  'backend-error',
  `${what} failed with status ${response.status}`,
  { status: response.status },
);

export const issue = (level, code, fields = {}) => ({
  level, code, ...fields,
});
