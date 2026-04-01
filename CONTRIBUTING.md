# Contributing

## Development

```bash
npm install
npm test
```

## Scope

This project optimizes for three things:

- zero runtime dependencies
- low false positive rate
- high signal terminal output for real incident response

Changes that add runtime dependencies, weaken static guarantees, or add heavy abstraction should come with a strong justification

## Pull Requests

- keep the CLI zero-dependency at runtime
- add or update integration tests for any scanner or CLI behavior change
- keep README examples aligned with actual output
- prefer small, reviewable PRs over large mixed refactors

## Bug Reports

The most valuable reports include:

- a minimal reproduction
- expected vs actual output
- package manager and Node version
- whether the case involves workspaces, install hooks, or registry metadata
