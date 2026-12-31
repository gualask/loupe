<img src="src/web/brand/logo.svg" alt="" width="56" height="56">

# Loupe

Upload an HTML mockup, share a link, collect pinned feedback.

Loupe is a small self-hosted app for design reviews. An editor uploads a self-contained HTML
mockup and shares its link; reviewers place pins on precise elements of the page and comment on
them, together and in real time. Reviewers need no account, and no email server is required.

> **Status:** early release (0.x): ready to try, expect rough edges until 1.0.

## Features

- Pins anchored to page elements, picked with an inspector-style element selector
- Threads for pins and general comments that reopen when a reviewer replies after resolution
- Anonymous reviewers, with no sign-up prompt: generated names they can change, colors and live presence
- New versions on the same link, each starting a fresh round of feedback
- Each reviewer listed to editors with their open and resolved comments
- Share links that can be replaced, and mockups archived when the work is done
- Mockups isolated in a sandbox, so uploaded code cannot reach the app; forms, dialogs, CDNs and
  other capabilities are allowed one by one, by whoever runs the server
- Editor and admin accounts created through invite links
- One container, one port, one volume

## Safer than sending the file

A self-contained HTML mockup sent as a file runs, once opened, with nothing around it. Loupe
shows the same file inside a sandbox, where by default it can only run its own scripts:

| What the mockup's code can do | Opened as a file | Opened in Loupe |
|---|---|---|
| Load scripts, styles or trackers from other sites | Yes | No |
| Send requests to any site, including services on your internal network | Yes | No |
| Submit its forms to another site | Yes | No |
| Save files to the viewer's computer | Yes | No |
| Open pop-ups, or replace itself with another site | Yes | No: a link's address is shown above the mockup, with a button to open it |

Whoever runs the server can allow some of these when mockups need them, one setting each. A
sandbox does not judge content: a mockup can still draw anything, such as a fake form, and two
browser features that no server can block let it tell another site the network address of
whoever opens it. The details are in [Mockup permissions](docs/self-hosting.md#mockup-permissions).

## Quick start

```sh
docker run -d --name loupe -p 3000:3000 -v loupe-data:/data \
  -e LOUPE_PUBLIC_URL=http://loupe.example.com:3000 \
  gualask/loupe:latest
```

Set `LOUPE_PUBLIC_URL` to the address people use to reach Loupe: setup, invite and share links
are built from it. Then follow the first-run steps in the [self-hosting guide](docs/self-hosting.md).

## Documentation

- [Self-hosting](docs/self-hosting.md): installation, first run, configuration, reverse proxy
- [Development](docs/development.md): local setup and project commands
- [Specification](docs/SPEC.md): product behavior and architecture
- [Changelog](CHANGELOG.md)
- [Security policy](SECURITY.md): how to report a vulnerability

## License

[MIT](LICENSE) © 2026 Andrea Gualandi (Gorgonauta)
