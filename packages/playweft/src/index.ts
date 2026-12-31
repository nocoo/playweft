export { PLAYWEFT_VERSION } from "./cli-main";
export {
  type CompatFinding,
  scanDirectoryCompat,
  scanSourceForSafariEdgeIssues,
} from "./compat-guard";
export { ExpectError, type ExpectFunction, expect } from "./expect";
export {
  type ActionOptions,
  ElementHandle,
  type FilterOptions,
  JSHandle,
  Locator,
  type RoleOptions,
  type TextMatchOptions,
} from "./locator";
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
} from "./network";
export { BrowserContext, Clock, Frame, Keyboard, Mouse, Page } from "./page";
export { type RunnerCliOptions, type RunSummary, runPlayweftSuite } from "./runner";
export { defineConfig, devices, type TestInfo, test } from "./test-api";
export type {
  DeviceDescriptor,
  PlaywrightProjectConfig,
  PlaywrightTestConfig,
  UrlMatcher,
  UseOptions,
  ViewportSize,
  WebServerConfig,
} from "./types";
