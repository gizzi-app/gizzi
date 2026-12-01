# Changelog

## [0.2.0](https://github.com/gizzi-app/gizzi/compare/gizzi-v0.1.0...gizzi-v0.2.0) (2026-12-01)


### Features

* **memfs:** implement pure TypeScript Letta MemFS v2 engine ([c7e14a8](https://github.com/gizzi-app/gizzi/commit/c7e14a828159439b492afa1b9b8a7610ac64f231))
* **memfs:** implement pure TypeScript Letta MemFS v2 engine ([ed5b17a](https://github.com/gizzi-app/gizzi/commit/ed5b17a67525f69a4c7ccf43183f6efaaf022d52)), closes [#5](https://github.com/gizzi-app/gizzi/issues/5)


### Bug Fixes

* **memfs:** address Codex review findings (linear NFA regex, collisions, diffs, links, null-proto) ([ea76990](https://github.com/gizzi-app/gizzi/commit/ea769909027c5d94378f2d7080ca7ace0a34d3b8))
* **memfs:** address Codex round-2 findings (linear NFA globs, regex escapes, link titles, Unicode offsets) ([10e0e87](https://github.com/gizzi-app/gizzi/commit/10e0e87f150e847be8edd7675c6dd927cf4bc842))
* **memfs:** address Codex round-3 findings (relative links, final sigma, nested .git) ([eb2a1ce](https://github.com/gizzi-app/gizzi/commit/eb2a1ce3f1547eab1b04b7f749a85b463459db86))
* **memfs:** address Codex round-4 findings (code spans, frontmatter proto, Unicode \s, diff EOF LF) ([b7e4eb9](https://github.com/gizzi-app/gizzi/commit/b7e4eb97310276427521651d8bcd5763dd681024))
* **memfs:** emit Git diff mode headers for empty-file creation and deletion ([57b6faf](https://github.com/gizzi-app/gizzi/commit/57b6faf52e595ded656daf292cf5273078496949))
