# pi-codex-web-search

A pi package that adds a `web_search` tool backed by Codex CLI.

## Features

- Registers `web_search` in pi.
- Runs `codex exec` with `tools.web_search=true`.
- Returns concise markdown answers with source links.
- Nudges pi to use `web_search` for fresh/external information.

## Requirements

- `codex` CLI installed and authenticated on the user's machine.

## Install (GitHub only, no npm)

### Install latest from default branch

```bash
pi install git:github.com/<you>/<repo>
```

### Install a pinned release tag (recommended)

```bash
pi install git:github.com/<you>/<repo>@v0.1.0
```

Then in pi:

```text
/reload
```

## Tag-based release flow (maintainer)

```bash
# from main, after committing changes
git tag -a v0.1.0 -m "Release v0.1.0"
git push origin main --tags
```

Users can then install that exact version via:

```bash
pi install git:github.com/<you>/<repo>@v0.1.0
```

For a new version, create a new tag (for example `v0.2.0`) and users install that tag.

## Tool signature

```ts
web_search({
  query: string,
  focus?: string,
  model?: string,
  timeoutMs?: number,      // default 60000
  maxSearchActions?: number // default 6
})
```

The extension enforces a "finish quickly" prompt, bounded search-action budget by default, and a hard process guard that stops Codex if it exceeds the configured action limit or timeout.

## Package layout

- `extensions/codex-web-search.ts`
- `package.json` (`pi.extensions` points at `./extensions`)
