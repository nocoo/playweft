export { PLAYWEFT_VERSION } from "./cli-main.ts";
export {
  type CompatFinding,
  scanDirectoryCompat,
  scanSourceForSafariEdgeIssues,
} from "./compat-guard.ts";
export { ExpectError, type ExpectFunction, expect } from "./expect.ts";
export {
  type ActionOptions,
  ElementHandle,
  type FilterOptions,
  JSHandle,
  Locator,
  type RoleOptions,
  type TextMatchOptions,
} from "./locator.ts";
export {
  type APIFetchOptions,
  APIRequestContext,
  APIResponse,
  Request,
  Response,
  Route,
  type RouteContinueOptions,
  type RouteFulfillOptions,
  type RouteHandler,
} from "./network.ts";
export { BrowserContext, Clock, Keyboard, Mouse, Page } from "./page.ts";
export { type RunnerCliOptions, type RunSummary, runPlayweftSuite } from "./runner.ts";
export { defineConfig, devices, type TestInfo, test } from "./test-api.ts";
export type {
  DeviceDescriptor,
  PlaywrightProjectConfig,
  PlaywrightTestConfig,
  UrlMatcher,
  UseOptions,
  ViewportSize,
  WebServerConfig,
} from "./types.ts";
