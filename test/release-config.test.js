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
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const probe = path.join(root, 'test', 'fixtures', 'release-probe.js');
const { workspaces } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

const expected = {
  'da-parser': { tagPrefix: 'v', releaseType: 'patch' },
  'da-merge': { tagPrefix: '@adobe/da-merge-v', releaseType: 'minor' },
};

const env = {
  PATH: process.env.PATH,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });

const commitFile = (repo, file, message) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), message);
  git(repo, 'add', file);
  git(repo, 'commit', '--no-gpg-sign', '-m', message);
};

describe('release configuration', () => {
  let repo;
  const results = {};

  before(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'da-tools-release-'));
    symlinkSync(path.join(root, 'node_modules'), path.join(repo, 'node_modules'));
    for (const file of ['package.json', '.releaserc.cjs']) {
      cpSync(path.join(root, file), path.join(repo, file));
    }
    for (const workspace of workspaces) {
      mkdirSync(path.join(repo, workspace));
      for (const file of ['package.json', '.releaserc.cjs']) {
        if (existsSync(path.join(root, workspace, file))) {
          cpSync(path.join(root, workspace, file), path.join(repo, workspace, file));
        }
      }
    }
    git(repo, 'init', '--quiet');
    commitFile(repo, 'README.md', 'chore: initial');
    commitFile(repo, 'da-parser/src/fix.js', 'fix: parser change');
    commitFile(repo, 'da-merge/src/feature.js', 'feat: merge change');
    commitFile(repo, 'README.md', 'docs: readme');

    for (const workspace of workspaces) {
      const stdout = execFileSync(process.execPath, [probe], {
        cwd: path.join(repo, workspace), env, encoding: 'utf8',
      });
      results[workspace] = JSON.parse(stdout);
    }
  });

  after(() => rmSync(repo, { recursive: true, force: true }));

  it('declares expectations for every workspace', () => {
    assert.deepEqual(Object.keys(expected).sort(), [...workspaces].sort());
  });

  workspaces.forEach((workspace) => {
    describe(workspace, () => {
      it('has a package-local release config', () => {
        assert.ok(existsSync(path.join(root, workspace, '.releaserc.cjs')));
      });

      it('uses the intended tag format', () => {
        assert.equal(results[workspace].tagFormat, `${expected[workspace].tagPrefix}\${version}`);
      });

      it('releases only for its own commits', () => {
        assert.equal(results[workspace].releaseType, expected[workspace].releaseType);
      });

      it('reports failures through the GitHub plugin', () => {
        const { failError } = results[workspace];
        assert.ok(failError, 'fail step should report an error without a token');
        assert.ok(failError.every((e) => /^(EGHNOTOKEN|ENOGHTOKEN)/.test(e)), failError.join('\n'));
      });
    });
  });
});
