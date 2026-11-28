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
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const NO_STORE_PORT = 8003;

createServer(async (request, response) => {
  try {
    const body = await readFile(new URL(`./test/fixtures${new URL(request.url, 'http://x').pathname}`, import.meta.url));
    response.writeHead(200, {
      'content-type': 'application/javascript',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
}).listen(NO_STORE_PORT);

export default {
  coverageConfig: {
    exclude: [
      '**/fixtures/**',
      '**/node_modules/**',
    ],
  },
  nodeResolve: true,
  middleware: [
    async (context, next) => {
      await next();
      context.set('access-control-allow-origin', '*');
    },
  ],
  port: 8002,
};
