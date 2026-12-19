# Changelog

## 0.2.0 - 2026-12-19
- Cause-dependent failure fingerprints via `recordToolFailure`/`recordToolSuccess`: infrastructure causes ignore args, input causes include them, per-tool failure cap backstops cause cycling. (Design discussed with Malbolged on dev.to.)

## 0.1.0 - 2026-12-13
- Initial release: token/cost/time/tool-call limits, repeated-call detection, audit JSON, wrap helper, backoff, CLI, examples, and tests.
