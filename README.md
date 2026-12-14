# DA Tools

A collection of tools for the [DA (Document Authoring)](https://da.live) platform.

## Tools

| Tool | Description |
|------|-------------|
| [da-parser](./da-parser) | Parser for converting DA Admin HTML to ProseMirror/YDoc format |
| [da-merge](./da-merge) | Merge engine for DA copies: diff markup, smart merge, and smart overwrite |

## Getting Started

```bash
# Install all dependencies
npm install

# Run tests across all tools
npm test

# Lint all tools
npm run lint
```

## Structure

This is an npm workspaces monorepo. Each tool lives in its own directory with its own `package.json`.

```
da-tools/
├── package.json          # Root workspace config
├── da-parser/            # HTML → ProseMirror parser
│   ├── src/
│   ├── test/
│   └── ...
├── da-merge/             # Merge engine for loc and MSM copies
└── (future tools)
```

## Adding a New Tool

1. Create a new directory at the root: `mkdir da-new-tool`
2. Add a `package.json` in the new directory
3. Add the directory name to the `workspaces` array in the root `package.json`
4. Add a package-local `.releaserc.cjs` in the new directory. Releases run per workspace, so a workspace without one is not configured for its own tags and commit analysis. Use `module.exports = require('../.releaserc.cjs');` for the default `<package-name>-v<version>` tags, or spread the root config and set `tagFormat` (as `da-parser` does to keep `v<version>` tags). The root config limits analysis and release notes to commits touching the workspace and reports failures directly through `@semantic-release/github`.
5. Add the workspace and its expected `tagFormat` and release type to `expected` in `test/release-config.test.js`. `npm run test:release` fails if a workspace has no release config, no expectation, the wrong tag format, or picks up commits from other workspaces.

## License

Apache-2.0
