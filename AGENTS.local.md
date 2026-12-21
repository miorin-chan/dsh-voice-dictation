# AGENTS.local

Project rules for `@miorin/dsh-voice-dictation`.
This file supplements [AGENTS.md](AGENTS.md); read that file first.
Where the two conflict, this file wins.

## Scope

- This package is a build-time client library for DeepSeek Harness plugins that consume `remote.speech`.
  Keep it within the scope and invariants recorded in [DESIGN.md](DESIGN.md).
- Share dictation behavior, eight-language copy and reusable controls through the React entry.
  Consumers own editor-specific selection, conflict handling, persistence and surrounding layout.

## Project documentation

- `README.md` is for consumers and prefers English; `README.zh.md` is its Chinese version.
- [DESIGN.md](DESIGN.md) is the product design entry point in Chinese.
- `CHANGELOG.md` records changes for each release.

## Implementation

- Use TypeScript with zero runtime dependencies.
  Inject the consumer's React and DSH primitives.
  Only the React entry uses `@types/react` during development.
- Published type declarations must not leak `@deepseek-ai/*` or Node ambient declarations to consumers.
  Keep the core entry independent of React types.
  Run `npm run check` before delivery.

## Markdown

- From the workspace root, run `python3 -B tools/reflow/src md <path>` to format edited Markdown.
- Keep the generated `AGENTS.md` byte-for-byte identical to the shared template.
