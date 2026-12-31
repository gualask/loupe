# Development

## Requirements

- Node.js 26.13 or newer (native Argon2id); `.nvmrc` names the exact release, so `nvm use`
  picks it
- pnpm 12 (see `packageManager` in `package.json` for the exact version)

## Setup

```sh
pnpm install
pnpm dev
```

`pnpm dev` starts three processes: the Hono server on port 3000, Vite on port 5173 and the bridge
build in watch mode. Open `http://localhost:5173`; Vite forwards API and mockup requests to the
server. Local data is stored in `./data`.

## Commands

| Command | Purpose |
|---|---|
| `pnpm dev` | Run the app in development mode |
| `pnpm build` | Type-check and build the web app and the bridge into `dist/` |
| `pnpm start` | Run the production server from the working tree, after `pnpm build` |
| `pnpm test` | Run the tests (Vitest) |
| `pnpm test:watch` | Rerun affected tests as files change |
| `pnpm lint` | Check formatting and lint rules (Biome); `pnpm format` fixes formatting |
| `pnpm typecheck` | Type-check the whole project |
| `pnpm knip` | Find unused files, exports and dependencies |
| `pnpm knip --production` | Check the runtime code, including the maintenance CLI, without tests or their helpers |
| `pnpm db:generate` | Generate a migration after changing the database schema |
| `docker build -t loupe .` | Build the production image |

The Dockerfile needs BuildKit, the default builder of Docker Desktop and of the Docker Engine
packages; a Docker CLI without the buildx plugin (for example Homebrew's) falls back to the legacy
builder, which cannot build it.

## Releases

Pushing a version tag runs `.github/workflows/release.yml`: the same checks as above, then a
multi-platform image (`linux/amd64`, `linux/arm64`) published to Docker Hub as `gualask/loupe`
and to `ghcr.io/gualask/loupe`. Nothing runs on branch pushes. Docker Hub needs two repository
secrets: `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`, an access token with Read & Write
permission. The image is first published under its version only, then scanned with Grype on
both platforms: only when no High or Critical vulnerability has a fix available do the other
tags (below) move to it and the workflow create a GitHub Release, whose notes are the version's
section of `CHANGELOG.md`; it fails if that section is missing. After a failed scan, release a
new version once the base image carries the fix. The workflow's actions are pinned to a commit,
since a tag can be moved: to update one, replace the commit and the version noted beside it.

`.nvmrc` names the exact Node.js release. The `Dockerfile` cannot read it, so the workflow's checks
also compare it with `NODE_VERSION` in the `Dockerfile` and with the runtime image (Google's
distroless Node.js), which is tagged by major release only. To change Node.js, update `.nvmrc`
and `NODE_VERSION` together, once the distroless image runs that release.

1. Move the `[Unreleased]` entries of `CHANGELOG.md` into the new version and commit.
2. Tag and push: `git tag v0.1.0 && git push origin v0.1.0`.

A stable version (`v1.2.3`) is tagged `1.2.3`, then `1.2` and `latest` once scanned; a
pre-release (`v1.2.3-rc.1`) only gets its own tag, on both registries. The first published image is private
on GitHub: make the package public once in its settings.

## Project layout and conventions

Code layout, coding rules, security invariants and the changelog policy are described in
[`AGENTS.md`](../AGENTS.md), which applies to human contributors and coding agents alike. Product
behavior and architecture are in [`SPEC.md`](SPEC.md).
