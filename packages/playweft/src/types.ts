export interface ViewportSize {
  width: number;
  height: number;
}

export interface DeviceDescriptor {
  viewport: ViewportSize;
  userAgent: string;
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  defaultBrowserType: "chromium" | "webkit" | "firefox";
}

export interface StorageStateCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface StorageStateOrigin {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
}

export interface StorageStateData {
  cookies: StorageStateCookie[];
  origins: StorageStateOrigin[];
}

export interface ScreenshotOptions {
  path?: string;
  type?: "png" | "jpeg";
  quality?: number;
  fullPage?: boolean;
  clip?: { x: number; y: number; width: number; height: number };
  omitBackground?: boolean;
  timeout?: number;
}

export interface FilePayload {
  name: string;
  mimeType: string;
  buffer: Buffer | Uint8Array;
}

export type SetInputFilesInput = string | string[] | FilePayload | FilePayload[];

export interface UseOptions {
  baseURL?: string;
  headless?: boolean;
  viewport?: ViewportSize | null;
  userAgent?: string;
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
  timezoneId?: string;
  actionTimeout?: number;
  navigationTimeout?: number;
  extraHTTPHeaders?: Record<string, string>;
  httpCredentials?: { username: string; password: string };
  offline?: boolean;
  colorScheme?: "light" | "dark" | "no-preference" | null;
  defaultBrowserType?: string;
  browserName?: string;
  storageState?: string | StorageStateData;
  acceptDownloads?: boolean;
  /** Opt-in shift-left guard: fail tests on unexempted pageerror, console.error, or HTTP >= 500. */
  strictReadiness?: boolean;
  /** Exempt status codes (e.g. 503), URL substrings, or RegExps under `strictReadiness`. */
  allowHttpErrors?: Array<number | string | RegExp>;
  /** Exempt console.error / pageerror message substrings or RegExps under `strictReadiness`. */
  allowConsoleErrors?: Array<string | RegExp>;
}

export interface PlaywrightProjectConfig {
  name: string;
  testDir?: string;
  testMatch?: string | RegExp | Array<string | RegExp>;
  testIgnore?: string | RegExp | Array<string | RegExp>;
  workers?: number | string;
  retries?: number;
  timeout?: number;
  dependencies?: string[];
  use?: UseOptions;
}

export interface WebServerConfig {
  command?: string;
  /** Serve a prebuilt static directory natively via Bun.serve with 0 subprocesses (`<1ms` boot). */
  staticDir?: string;
  /** Fallback extensionless routes to `index.html` when `staticDir` is set (default `true`). */
  spaFallback?: boolean;
  url?: string;
  port?: number;
  cwd?: string;
  timeout?: number;
  reuseExistingServer?: boolean;
  env?: Record<string, string>;
}

export interface PlaywrightTestConfig {
  testDir?: string;
  testMatch?: string | RegExp | Array<string | RegExp>;
  testIgnore?: string | RegExp | Array<string | RegExp>;
  timeout?: number;
  expect?: { timeout?: number };
  fullyParallel?: boolean;
  forbidOnly?: boolean;
  retries?: number | "smart";
  workers?: number | string;
  reporter?: unknown;
  outputDir?: string;
  globalSetup?: string | ((config: PlaywrightTestConfig) => unknown | Promise<unknown>);
  globalTeardown?: string | ((config: PlaywrightTestConfig) => unknown | Promise<unknown>);
  use?: UseOptions;
  projects?: PlaywrightProjectConfig[];
  webServer?: WebServerConfig | WebServerConfig[];
  failOnFlakyTests?: boolean;
  isolateWorkers?: boolean;
}

export type SelectorStep =
  | { kind: "css"; selector: string }
  | { kind: "xpath"; expression: string }
  | { kind: "invalid"; message: string }
  | {
      kind: "role";
      role: string;
      name?: string;
      nameRegex?: { source: string; flags: string };
      exact?: boolean;
      level?: number;
      checked?: boolean | "mixed";
      disabled?: boolean;
      expanded?: boolean;
      selected?: boolean;
      pressed?: boolean | "mixed";
      includeHidden?: boolean;
    }
  | {
      kind: "text";
      text?: string;
      textRegex?: { source: string; flags: string };
      exact?: boolean;
    }
  | {
      kind: "label";
      text?: string;
      textRegex?: { source: string; flags: string };
      exact?: boolean;
    }
  | {
      kind: "attr_match";
      attr: "placeholder" | "data-testid" | "alt" | "title";
      text?: string;
      textRegex?: { source: string; flags: string };
      exact?: boolean;
    }
  | { kind: "nth"; index: number } // 0 = first, -1 = last, >=0 = nth
  | {
      kind: "filter";
      hasText?: string;
      hasTextRegex?: { source: string; flags: string };
      hasNotText?: string;
      hasNotTextRegex?: { source: string; flags: string };
      hasSteps?: SelectorStep[];
      hasNotSteps?: SelectorStep[];
    }
  | { kind: "and"; otherSteps: SelectorStep[] }
  | { kind: "or"; otherSteps: SelectorStep[] }
  | { kind: "scope"; innerSteps: SelectorStep[] };

export type UrlMatcher = string | RegExp | ((url: URL) => boolean);
