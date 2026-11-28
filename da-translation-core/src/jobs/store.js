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
export const JOBS_DIR = '/.da/loc/jobs';
export const JOB_VERSION = 1;
export const LEASE_MS = 2 * 60 * 1000;
export const LEASE_MARGIN_MS = 30 * 1000;
export const ACTIVE_STATES = ['running', 'paused', 'waiting'];

export const jobPath = (jobId) => `${JOBS_DIR}/${jobId}.json`;

export const isActive = (job) => ACTIVE_STATES.includes(job.state);

export default function createJobStore({ api, clock }) {
  async function read({ site, jobId }) {
    const backend = await api.backend(site);
    const result = await backend.source.get({ site, path: jobPath(jobId) });
    if (result.status === 404) return { ok: false, status: 404 };
    if (!result.ok) return { ok: false, status: result.status };
    let job;
    try {
      job = JSON.parse(result.text);
    } catch {
      return { ok: false, status: 422 };
    }
    if (job.version !== JOB_VERSION) return { ok: false, status: 422 };
    return {
      ok: true, job, etag: result.etag, now: result.date ?? clock(),
    };
  }

  async function write(job, etag) {
    const backend = await api.backend(job.site);
    const put = await backend.source.put({
      site: job.site,
      path: jobPath(job.jobId),
      body: JSON.stringify(job),
      contentType: 'application/json',
      ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }),
    });
    if (put.ok && !put.etag) {
      const stat = await backend.source.stat({ site: job.site, path: jobPath(job.jobId) });
      return { ...put, etag: stat.etag };
    }
    return put;
  }

  async function list(site) {
    const backend = await api.backend(site);
    const listed = await backend.source.list({ site, path: JOBS_DIR });
    if (listed.status === 404) return { ok: true, ids: [] };
    if (!listed.ok) return { ok: false, status: listed.status };
    return {
      ok: true,
      ids: listed.items.filter((item) => !item.isFolder && item.name.endsWith('.json'))
        .map((item) => item.name.slice(0, -'.json'.length)),
    };
  }

  return { read, write, list };
}
