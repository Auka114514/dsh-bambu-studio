# Changelog

## 0.1.0 — 2026-12-19

Initial release.

### Added

- DeepSeek Harness Host bundle with six tools: `bambu_status`, `bambu_presets`, `bambu_slice`, `bambu_job`, `bambu_inspect`, and `bambu_open`.
- Local Bambu Studio discovery and safe, minimal preference extraction.
- System/user profile index with inheritance/include flattening and printer compatibility filtering.
- Background slicing through the installed Bambu Studio CLI with arrange, orient, rotation, plate selection, preset overrides, job persistence, logs, cancel, and wait.
- Read-only 3MF inspection, slice summary extraction, and plate thumbnail export without external dependencies.
- Bilingual plugin metadata, localized detail documents, original icon and feature illustration.
- Unit tests, optional live CLI test, package validation, and GitHub Actions CI.

### Verified

- Windows, DeepSeek Harness `0.3.0-rc.3`, Bambu Studio `02.09.02.65`.
- 25 tests passed locally, including a live STL slice and re-slicing the exported project using its embedded settings.
