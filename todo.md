# Security review of Loupe 0.2.1 — 2026-11-26

Grype 0.122.1, with its 2026-11-26 database, found the following distinct Debian CVEs.
Each row counts a CVE once across all affected packages. Counts were identical on both
architectures where both were scanned.

| Image scanned | Linux architectures scanned | CVEs | Critical | High | With a fix | High with a fix |
|---|---|---:|---:|---:|---:|---:|
| Published Loupe `0.2.1` | amd64, arm64 | 106 | 0 | 27 | 18 | 3 |
| Updated `node:26.13.1-slim` base | amd64 | 90 | 0 | 24 | 2 | 0 |
| Google `nodejs26-debian13:nonroot` base | amd64, arm64 | 35 | 0 | 12 | 0 |

All Grype findings in the published Loupe image were in Debian packages. The base-image
rows measure the runtime candidates before adding Loupe. Each CVE still needs a separate
assessment of whether Loupe can reach the affected code.

The scans used these image index digests.

- `ghcr.io/gualask/loupe@sha256:7bc91711c7150a69a91312bb1ced50f25f810d77168db84ad7bb81fa4a5a80f5`
- `docker.io/library/node@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5`
- `gcr.io/distroless/nodejs26-debian13@sha256:a84242e747fbb5aaaa0180c273b6f7130ca34b3300082192ef58eea96089eb3c`

At this tag, all 179 tests passed and `pnpm audit --prod` reported zero advisories across
the four production dependencies. Existing controls include the sandbox and CSP on uploaded
HTML, validation of messages from the mockup iframe, hashed session IDs and a concurrency
limit on Argon2id password checks. [Authentication and mockup isolation](docs/SPEC.md)

## Next steps

Everything ships in one release, built from two commits: first the security fixes, then the
image and release pipeline.

### Commit 1: security fixes

- [x] Recheck the issuer's session and current admin role inside the transaction that creates an
  invite or changes an account — done when: regression tests show that an invite or account
  change whose issuer is demoted or disabled before the write is refused and leaves no row
  ([Admin routes](src/server/routes/admin.ts))
- [x] When inserting a login session, atomically verify that the account is active and its current
  password hash matches the verified one — done when: a test where a password reset completes
  during Argon2id verification leaves the old credentials with no usable session
  ([Credential checks](src/server/auth/accounts.ts), [Login route](src/server/routes/auth.ts))
- [x] Set `Cache-Control: no-store` on every `/api/*` response — done when: tests assert the
  header on authenticated `/api/auth/me` and `/api/projects` and on an error response, and the
  spec states the policy ([HTTP middleware](src/server/app.ts),
  [HTTP caching specification](docs/SPEC.md#8-architecture))

### Commit 2: image and release pipeline

- [ ] Move the final stage to `gcr.io/distroless/nodejs26-debian13:nonroot` and keep the build
  stages: `/nodejs/bin` on `PATH`, `USER 1000:1000`, `/data` copied with `--chown=1000:1000`,
  an empty `ENTRYPOINT` with `CMD ["node", "src/server/index.ts"]`, an exec-form health check,
  `loupe` as a `#!/nodejs/bin/node` script importing `cli.ts`, and no QEMU setup in the release
  workflow — done when: on amd64 and arm64 a volume written by 0.2.1 starts and migrates,
  `/healthz` reports healthy, `docker exec loupe loupe reset-link <username>` prints a link, and
  the self-hosting guide says the image has no shell ([Dockerfile](Dockerfile),
  [Self-hosting guide](docs/self-hosting.md),
  [Distroless Node runtime](https://github.com/GoogleContainerTools/distroless/blob/main/nodejs/README.md))
- [x] Scan both final image digests before tagging `latest` and the minor version — done when:
  the release workflow pushes the version tag, scans amd64 and arm64, and moves the other tags
  only if neither has a High or Critical finding with an available fix
  ([Release workflow](.github/workflows/release.yml))

### Release

- [x] Publish both commits as a single release, 0.2.2 — done when: `[Unreleased]` in the changelog
  covers the three fixes and the image without a shell, the tag is pushed, and both registries
  serve the scanned digests ([Changelog](CHANGELOG.md))
