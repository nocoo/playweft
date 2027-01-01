# Upstream Playwright Conformance Test Attribution

The conformance tests and static HTML fixtures under `e2e/upstream/` are adapted from the official Microsoft Playwright test suite:

- Upstream repository: https://github.com/microsoft/playwright
- Upstream commit: `caf60ae7e953a04aca123fe2a356d2b2d7a81c00`
- Upstream paths: `tests/page/`, `tests/library/`, `tests/assets/`, `tests/config/testserver/`

## Copyright and License Notice

Copyright 2017 Google Inc. All rights reserved.
Modifications copyright (c) Microsoft Corporation.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use these files except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.

## Adaptation Notes for Playweft

- Preserves official upstream test IDs (`SE-*`, `LO-*`, `EX-*`, `CH-*`, `FI-*`, `SO-*`, `RO-*`, `NA-*`, `AR-*`, `CO-*`) and behavioral assertions.
- Targets Playweft's documented 188-symbol Chromium-only runtime contract (`docs/04-api-compatibility-and-pruning.md`), routing legacy `page.$` / `page.click(selector)` helpers through first-class `page.locator(selector)` equivalents and excluding intentionally pruned Tier-X surfaces (non-Chromium engines, pixel-diff screenshots, HAR/video/PDF, Electron/Android).
