# Third-Party Notices

Playweft (`@nocoo/playweft`) is licensed under the MIT License (see `LICENSE`).

## Microsoft Playwright Compatibility Semantics (Apache-2.0)

Playweft implements clean-room drop-in API compatibility with `@playwright/test` (https://github.com/microsoft/playwright), which is distributed by Microsoft Corporation under the Apache License, Version 2.0. Playweft does not bundle or modify `@axe-core/playwright` (MPL-2.0).

```text
Copyright (c) Microsoft Corporation.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

## Mozilla Public Suffix List Data (MPL-2.0)

`packages/playweft/src/psl-data.ts` embeds the Public Suffix List dataset (https://publicsuffix.org/) maintained by the Mozilla Foundation and contributors under the Mozilla Public License, Version 2.0 (https://www.mozilla.org/en-US/MPL/2.0/). The compiled rule set is used solely as a read-only lookup table for RFC 6265 cookie domain and CHIPS partition boundary enforcement.
