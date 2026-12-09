# Contributing

```bash
npm install
npm test          # typecheck + vitest
npm run build     # tsc → dist/
npm run format    # prettier + eslint --fix
npm run ci-lint   # what CI runs
```

release-please cuts releases; never bump `package.json`'s version by hand.
Squash-merge pull requests with a Conventional Commit title: `feat` gives a
minor release, `fix`, `perf` or `revert` a patch, and `!` or a
`BREAKING CHANGE:` footer a major one. release-please keeps a
`chore: release x.y.z` pull request open; merging it tags the release,
creates the GitHub Release and publishes to npm through trusted publishing,
all in `.github/workflows/publish.yml`. The release notes are generated from
the merged pull requests, grouped by the labels `label-by-title.yml` sets
from their titles.

The layout of the code and the rules it keeps are in [AGENTS.md](AGENTS.md).
