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
import globals from 'globals';
import { defineConfig, globalIgnores } from '@eslint/config-helpers'
import { recommended, source, test } from '@adobe/eslint-config-helix';

export default defineConfig([
  globalIgnores([
    'coverage',
    'dist/*',
    'da-merge/src/object_hash.js',
    'da-merge/test/mocks/da-parser-v2/*',
    'da-translation-core/dist/*',
    'da-translation-core/test/fixtures/*',
    'da-translation-core/test/fixtures/**/*',
  ]),
  {
    languageOptions: {
      ...recommended.languageOptions,
      globals: {
        ...globals.browser,
        ...globals.es6,
        ...globals.node,
        __rootdir: true,
      },
    },
    rules: {
      'class-methods-use-this': 0,
      'import/prefer-default-export': 0,

      'indent': ['error', 2, {
        ignoredNodes: ['TemplateLiteral *'],
        SwitchCase: 1,
      }],

      'max-statements-per-line': ['error', { max: 2 }],

      'no-await-in-loop': 0,

      'no-param-reassign': [2, { props: false }],

      'no-unused-vars': ['error', {
        argsIgnorePattern: '^_$|^e$',
        caughtErrorsIgnorePattern: '^_$|^e$',
        varsIgnorePattern: '^_$|^e$',
      }],

      'object-curly-newline': ['error', {
        multiline: true,
        minProperties: 6,
        consistent: true,
      }],

      // match da-nx: allow single-line if/else without braces
      curly: ['error', 'multi-line'],
    },
    plugins: {
      import: recommended.plugins.import,
    },
    extends: [recommended],
  },
  source,
  test,
  {
    ...test,
    files: [...test.files, '**/test/**.js'],
    rules: {
      'no-console': 'off',
      'no-unused-expressions': 0,
    },
  },
  {
    files: ['da-merge/src/**/*.js'],
    rules: {
      'no-restricted-globals': ['error', 'window', 'document', 'Node', 'DOMParser', 'fetch'],
    },
  },
  {
    files: ['da-translation-core/src/**/*.js'],
    rules: {
      'no-restricted-globals': ['error', 'window', 'document', 'Node', 'DOMParser', 'fetch'],
    },
  },
  {
    files: ['da-translation-core/test/**/*.js'],
    languageOptions: { globals: { ...globals.mocha } },
    rules: {
      'max-len': 0,
      'no-script-url': 0,
      'object-curly-newline': 0,
      'object-property-newline': 0,
      'no-use-before-define': 0,
      'import/no-extraneous-dependencies': ['error', { devDependencies: true }],
    },
  },
  {
    files: ['da-translation-core/src/jobs/**/*.js'],
    rules: {
      'consistent-return': 0,
      'no-use-before-define': 0,
      'no-continue': 0,
      'max-len': ['error', 130],
    },
  },
  {
    files: ['da-translation-core/src/backend/md5.js'],
    rules: { 'no-bitwise': 0 },
  },
]);
