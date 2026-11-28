# DA Tools

A collection of tools for the [DA (Document Authoring)](https://da.live) platform.

## Tools

| Tool | Description |
|------|-------------|
| [da-parser](./da-parser) | Parser for converting DA Admin HTML to ProseMirror/YDoc format |
| [da-merge](./da-merge) | Merge engine for DA copies: diff markup, smart merge, and smart overwrite |
| [da-translation-core](./da-translation-core) | Core library for DA localization: config, tree, status, and the browser connector host |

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
├── da-translation-core/  # Config, tree, status, connector host
└── (future tools)
```

## Adding a New Tool

1. Create a new directory at the root: `mkdir da-new-tool`
2. Add a `package.json` in the new directory
3. Add the directory name to the `workspaces` array in the root `package.json`

## License

Apache-2.0
