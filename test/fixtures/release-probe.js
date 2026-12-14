/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import { execFileSync } from 'node:child_process';
import getConfig from 'semantic-release/lib/get-config.js';

const logger = {
  scopeName: 'probe',
  scope() {
    return logger;
  },
  log() {},
  warn() {},
  error() {},
  success() {},
  info() {},
};

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

const readCommits = () => git('log', '--format=%H%x00%B%x00').split('\0\n')
  .filter(Boolean)
  .map((entry) => {
    const [hash, message] = entry.split('\0');
    return { hash: hash.trim(), message: message.trim() };
  });

process.on('unhandledRejection', () => {});

const cwd = process.cwd();
const { options, plugins } = await getConfig({ cwd, env: process.env, logger }, {});
const context = {
  cwd,
  env: process.env,
  logger,
  options,
  branch: { name: 'main' },
  lastRelease: {},
};

const releaseType = await plugins.analyzeCommits({ ...context, commits: readCommits() });

let failError = null;
try {
  await plugins.fail({ ...context, errors: [new Error('release failed')] });
} catch (e) {
  failError = [...(e.errors || [e])].map((err) => `${err.code || err.name}: ${err.message}`);
}

console.log(JSON.stringify({ tagFormat: options.tagFormat, releaseType, failError }));
