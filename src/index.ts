export { version } from "./version.ts";

export { builtinProviders, type BrowserProviderName } from "./core/providers.ts";

export type {
  AbortOptions,
  BrowserSession,
  CloudflareBrowser,
  CreateSessionOptions,
  ScrapeResult,
  ScrapeOptions,
  ScreenshotResult,
  ScreenshotOptions,
  EvaluateResult,
  CrawlResult,
  CrawlPage,
  CrawlOptions,
  ResumeCrawlOptions,
  PdfResult,
  PdfOptions,
  WebSearchResult,
  WebSearchOptions,
  ExtractResult,
  ExtractOptions,
  LinksResult,
  LinkItem,
  AccessibilityNode,
  AccessibilityTreeOptions,
  AccessibilityTreeResult,
  WebMcpAnnotations,
  WebMcpTool,
  WebMcpToolsResult,
  WebMcpCallOptions,
  WebMcpCallResult,
  BrowserProvider,
  ProviderCapabilities,
  ProviderConfig,
  BrowserProviderFactory,
  ClientOptions,
} from "./core/types.ts";

export {
  type NavigationErrorOptions,
  type RateLimitErrorOptions,
  type TransportErrorOptions,
  BrowserError,
  HTTPError,
  AuthError,
  RateLimitError,
  TimeoutError,
  TransportError,
  UnknownProviderError,
  SessionError,
  SessionNotFoundError,
  SessionLimitError,
  NoProviderConfiguredError,
  NoProviderAvailableError,
  EmptyUrlError,
  ScrapeNotSupportedError,
  InvalidInputError,
  UnsupportedOperationError,
  BlockedPageError,
  NavigationError,
  PaymentError,
  normalizeError,
} from "./core/errors.ts";

export { Client, defaultClient, type PostRequest, type PostResponse } from "./core/client.ts";
export { register, create, providers, has, type ProviderEntry } from "./core/registry.ts";
export { resolveProvider, providerEnvKey } from "./core/resolve.ts";
export {
  type UrlOrSessionOptions,
  isNotFoundError,
  assertSessionId,
  assertUrlOrSession,
  notSupportedViaRest,
} from "./core/utils.ts";
