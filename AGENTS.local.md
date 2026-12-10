# AGENTS.local

Project rules for `@miorin/dsh-voice-dictation`.
This file supplements [AGENTS.md](AGENTS.md); read that file first.
Where the two conflict, this file wins.

## Scope

- This package is a build-time client library for DeepSeek Harness plugins that consume `remote.speech`.
  Keep it within the scope and invariants recorded in [DESIGN.md](DESIGN.md).
- Keep UI layout, icons, and localized copy inside each consumer plugin rather than hardcoding a single toolbar here.

## Project documentation

- `README.md` is for consumers and prefers English; `README.zh.md` is its Chinese version.
- [DESIGN.md](DESIGN.md) is the product design entry point in Chinese.
- `CHANGELOG.md` records changes for each release.

## Implementation

- Use TypeScript with zero runtime dependencies and zero `@deepseek-ai/*` or `react` dependencies.
- Published type declarations must not leak `@deepseek-ai/*` or Node ambient declarations to consumers.

## Markdown

- From the workspace root, run `python3 -B tools/reflow/src md <path>` to format edited Markdown.
- Keep the generated `AGENTS.md` byte-for-byte identical to the shared template.
