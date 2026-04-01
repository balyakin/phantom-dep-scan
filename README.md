# phantom-dep-scan

[![npm version](https://img.shields.io/npm/v/phantom-dep-scan)](https://www.npmjs.com/package/phantom-dep-scan)
[![runtime deps: 0](https://img.shields.io/badge/runtime%20deps-0-22c55e)](https://github.com/balyakin/phantom-dep-scan)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/balyakin/phantom-dep-scan/ci.yml?branch=main&label=CI)](https://github.com/balyakin/phantom-dep-scan/actions/workflows/ci.yml)

Catch supply chain attacks before `npm install` finishes

`phantom-dep-scan` is a zero-runtime-dependency CLI that detects phantom dependencies: packages declared in `package.json` but never imported anywhere in code. That pattern is unusually strong for supply chain compromise because malicious packages often exist only to execute install-time payloads

It works locally, scans monorepos, inspects install hooks, classifies risk, can auto-remove safe warnings, and emits both premium terminal output and CI-friendly JSON

## Why It Wins

- Zero runtime dependencies. No `chalk`, no `commander`, no `glob`, no telemetry, no hidden attack surface
- Detects behavior patterns, not just known CVEs. `npm audit` tells you what is already public. Phantom catches what looks wrong before a CVE exists
- Scans installed packages too. If a compromised dependency injects a hidden child dependency, Phantom can flag the parent package that added it
- Classifies payload risk. `WARNING`, `CRITICAL`, `RADIOACTIVE`
- Ships with `--fix` and `--install-hook`, so it is usable in real teams instead of being another passive report generator

## The Problem

When a package is compromised, attackers often add a dependency that the package never imports. The dependency exists only to run `preinstall` or `postinstall`

```mermaid
flowchart LR
  A[package.json declares plain-crypto-js] --> B[Source scan finds no imports]
  B --> C[Inspect install hooks]
  C --> D{Network or obfuscation IoC?}
  D -- yes --> E[RADIOACTIVE]
  D -- no --> F[CRITICAL]
  B --> G[No install hook]
  G --> H[WARNING]
```

## Quick Start

```bash
npx phantom-dep-scan .
```

```bash
npx phantom-dep-scan . --fail-on critical
```

```bash
npx phantom-dep-scan . --registry-check --json
```

## What It Detects

- Phantom dependencies across app code and installed packages
- npm, Yarn, and pnpm workspaces
- `preinstall`, `install`, and `postinstall` hooks
- Network indicators: `curl`, `wget`, `fetch`, `http.request`, `https.request`
- Obfuscation indicators: `eval(`, `Buffer.from(`, hex strings, suspiciously long base64 blobs
- Optional registry risk signals with `--registry-check`:
  - package published in the last 7 days
  - no npm attestation/provenance signal for Trusted Publisher
  - suspicious maintainer email domains such as `proton.me` and `tutanota.com`

## Severity Model

- `WARNING`: declared but never imported
- `CRITICAL`: phantom dependency plus install-time hook
- `RADIOACTIVE`: phantom dependency plus install-time hook plus network or obfuscation indicators

## Example Output

```text
🛡️  phantom-dep-scan v1.0.0 (Zero-dep scanner)
Scanning /Users/dev/my-project (Monorepo detected: 3 workspaces)...

✅ 342 dependencies checked in 120ms
✅ 89 dev-dependencies checked (42 allowlisted)

🚨 THREATS DETECTED:

  ☢️  RADIOACTIVE  plain-crypto-js@4.2.1
                 ├─ Issue: Not imported anywhere in source code
                 ├─ Lifecycle: postinstall hook detected
                 ├─ Payload: Install-time hook matched curl, eval(, Buffer.from(
                 ├─ Added by: axios@1.14.1 (dependencies)
                 ├─ Declared in: node_modules/axios/package.json
                 └─ => ACTION REQUIRED: Remove immediately and audit system!

📊 Summary: 1 radioactive, 0 critical, 1 warning
```

## CLI

```text
Usage: phantom-dep-scan [options] [path]

Options:
  --fix
  --install-hook
  --registry-check
  --json
  --no-dev
  --allowlist <packages>
  --fail-on <level>
```

## Auto Fix

`--fix` removes only safe `WARNING` dependencies from your own manifests, then reinstalls dependencies with the detected package manager

It does not auto-remove `CRITICAL` or `RADIOACTIVE` findings, and it never rewrites packages inside `node_modules`

## Protected By Phantom

Add this badge to your README:

```md
[![Protected by Phantom](https://img.shields.io/badge/Protected%20by-Phantom-blueviolet)](https://github.com/balyakin/phantom-dep-scan)
```

## Why Not X?

| Tool | What it does well | What Phantom does differently |
| --- | --- | --- |
| `npm audit` | Known CVE matching | Phantom detects suspicious dependency behavior before a CVE exists |
| Socket.dev / Datree | Rich ecosystem intelligence | Phantom runs fully local, needs no account, token, or outbound source upload |
| Generic unused-dep tools | Great for app cleanup | Phantom also inspects install hooks and escalates malicious-looking payloads |

## GitHub Actions

```yaml
name: phantom

on:
  pull_request:
  push:
    branches: [main]

jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm ci
      - run: npx phantom-dep-scan . --fail-on critical
```

## GitLab CI

```yaml
phantom_scan:
  image: node:20
  script:
    - npm ci
    - npx phantom-dep-scan . --fail-on critical
```

## Install A Hook

```bash
npx phantom-dep-scan . --install-hook
```

This writes `.git/hooks/pre-commit` and blocks commits when the selected severity threshold is reached

## Development

```bash
npm install
npm test
```

## Release

Package name availability was checked against npm and `phantom-dep-scan` is currently free

```bash
npm publish --provenance --access public
```

## License

MIT
