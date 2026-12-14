module.exports = {
  extends: "semantic-release-monorepo",
  plugins: [
    "@semantic-release/commit-analyzer",
    "@semantic-release/release-notes-generator",
    "@semantic-release/npm",
    ["@semantic-release/github", {}],
  ],
  fail: [["@semantic-release/github", {}]],
  branches: ['main'],
};
