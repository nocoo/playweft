export const PLAYWEFT_VERSION = "0.2.0";
export {
  type BrowserInstallOptions,
  type BrowserInstallPlan,
  type BrowserInstallResult,
  type CachedBrowserInfo,
  executeBrowserInstall,
  findCachedHeadlessShell,
  normalizeInstallTargets,
  PLAYWRIGHT_BROWSER_VERSION,
  planBrowserInstall,
  resolveBrowsersCacheDir,
  resolvePlaywrightBrowserVersion,
} from "./browser-install";
export {
  type CompatFinding,
  scanDirectoryCompat,
  scanSourceForSafariEdgeIssues,
} from "./compat-guard";
export {
  auditConfigSource,
  auditSpecSource,
  auditTestSuiteDirectory,
  type RouteHotspot,
  type SuiteAuditFinding,
  type SuiteAuditReport,
} from "./suite-audit";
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
export {
  Browser,
  BrowserContext,
  CDPSession,
  Clock,
  Dialog,
  Download,
  FileChooser,
  Frame,
  Keyboard,
  Mouse,
  Page,
} from "./page";
export type { RunnerCliOptions, RunSummary } from "./runner";
export async function runPlayweftSuite(
  options: import("./runner").RunnerCliOptions = {},
): Promise<import("./runner").RunSummary> {
  const { runPlayweftSuite: run } = await import("./runner");
  return run(options);
}
export { defineConfig, devices, type TestAttachment, type TestInfo, test } from "./test-api";
export type {
  DeviceDescriptor,
  FilePayload,
  PlaywrightProjectConfig,
  PlaywrightTestConfig,
  ScreenshotOptions,
  SetInputFilesInput,
  StorageStateCookie,
  StorageStateData,
  StorageStateOrigin,
  UrlMatcher,
  UseOptions,
  ViewportSize,
  WebServerConfig,
} from "./types";
