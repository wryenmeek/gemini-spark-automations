/**
 * Shared, strongly typed Google Apps Script (GAS) global mock factories for unit tests.
 *
 * Designed for VM-loaded GAS contexts (`vm.createContext`) across `test/*.test.ts`.
 */

export interface GasScriptProperties {
  getProperty: (key: string) => string | null;
  setProperty: (key: string, value: string) => void;
  deleteProperty: (key: string) => void;
  getProperties: () => Record<string, string>;
}

export interface GasPropertiesServiceMock {
  getScriptProperties: () => GasScriptProperties;
  store: Record<string, string>;
}

export interface GasScriptCache {
  get: (key: string) => string | null;
  put: (key: string, value: string, expirationInSeconds?: number) => void;
  remove: (key: string) => void;
}

export interface GasCacheServiceMock {
  getScriptCache: () => GasScriptCache | null;
  store: Record<string, string>;
  ttls: Record<string, number>;
}

export interface GasHttpResponse {
  getResponseCode: () => number;
  getContentText: () => string;
}

export type GasHttpResponseSpec =
  | GasHttpResponse
  | { code: number; body: string | unknown }
  | { status: number; body: string | unknown };

export interface GasFetchCall {
  url: string;
  options: any;
}

export type GasUrlFetchHandler = (url: string, options?: Record<string, any>) => GasHttpResponseSpec;

export interface GasUrlFetchAppMock {
  fetch: (url: string, options?: Record<string, any>) => GasHttpResponse;
  calls: GasFetchCall[];
}

export interface GasLoggerMock {
  log: (msg: unknown) => void;
  logs: string[];
}

export interface GasUtilitiesMock {
  formatDate: (date: Date | string | number, timeZone: string, format: string) => string;
  sleep: (ms: number) => void;
  base64Encode: (bytes: number[] | Uint8Array | Buffer) => string;
}

export interface GasSessionMock {
  getScriptTimeZone: () => string;
  getActiveUser: () => { getEmail: () => string };
  getEffectiveUser: () => { getEmail: () => string };
}

/**
 * Creates a backing-store-powered `PropertiesService` mock.
 *
 * `initial` values are shallow-copied into `.store`, which stays mutable for assertions
 * and state inspection across calls.
 */
export function createPropertiesServiceMock(
  initial: Record<string, string> = {},
  overrides: Partial<GasScriptProperties> = {},
): GasPropertiesServiceMock {
  const store: Record<string, string> = { ...initial };
  const scriptProperties: GasScriptProperties = {
    getProperty: (key: string) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key]! : null),
    setProperty: (key: string, value: string) => {
      store[key] = String(value);
    },
    deleteProperty: (key: string) => {
      delete store[key];
    },
    getProperties: () => ({ ...store }),
    ...overrides,
  };

  return {
    getScriptProperties: () => scriptProperties,
    store,
  };
}

/**
 * Creates a backing-store-powered `CacheService` mock that also tracks TTLs passed to `put()`.
 *
 * Pass `{ disabled: true }` to simulate `CacheService.getScriptCache()` returning `null`.
 */
export function createCacheServiceMock(
  initial: Record<string, string> = {},
  options: { disabled?: boolean; overrides?: Partial<GasScriptCache> } = {},
): GasCacheServiceMock {
  const store: Record<string, string> = { ...initial };
  const ttls: Record<string, number> = {};
  const scriptCache: GasScriptCache = {
    get: (key: string) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key]! : null),
    put: (key: string, value: string, expirationInSeconds?: number) => {
      store[key] = value;
      if (typeof expirationInSeconds === "number") {
        ttls[key] = expirationInSeconds;
      }
    },
    remove: (key: string) => {
      delete store[key];
    },
    ...(options.overrides ?? {}),
  };

  return {
    getScriptCache: () => (options.disabled ? null : scriptCache),
    store,
    ttls,
  };
}

/**
 * Builds a minimal GAS `HTTPResponse` object. Non-string bodies are JSON-serialized.
 */
export function createHttpResponse(status: number, body: string | unknown = ""): GasHttpResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    getResponseCode: () => status,
    getContentText: () => text,
  };
}

/**
 * Builds a `GasHttpResponse` wrapping a Gemini `generateContent` candidate text payload.
 */
export function createGeminiCandidateResponse(
  payload: string | Record<string, unknown> | unknown[],
  status = 200,
): GasHttpResponse {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return createHttpResponse(status, {
    candidates: [{ content: { parts: [{ text }] } }],
  });
}

function normalizeHttpResponse(spec: GasHttpResponseSpec): GasHttpResponse {
  if ("getResponseCode" in spec) {
    return spec;
  }
  if ("code" in spec) {
    return createHttpResponse(spec.code, spec.body);
  }
  return createHttpResponse(spec.status, spec.body);
}

/**
 * Creates a `UrlFetchApp` mock that records all calls in `.calls` and normalizes
 * either full `GasHttpResponse` objects or `{ code | status, body }` shorthand responses.
 */
export function createUrlFetchAppMock(handler: GasUrlFetchHandler): GasUrlFetchAppMock {
  const calls: GasFetchCall[] = [];
  return {
    fetch: (url: string, options?: Record<string, any>) => {
      calls.push({ url, options });
      return normalizeHttpResponse(handler(url, options));
    },
    calls,
  };
}

/**
 * Creates a `Logger` mock backed by an array of stringified log messages.
 */
export function createLoggerMock(logs: string[] = []): GasLoggerMock {
  return {
    log: (msg: unknown) => {
      logs.push(String(msg));
    },
    logs,
  };
}

/**
 * Creates a `Utilities` mock with ISO date formatting (`yyyy` / `yyyy-MM-dd`), no-op `sleep`,
 * and `base64Encode`. Pass `overrides` to customize individual methods (e.g., recording sleep ms).
 */
export function createUtilitiesMock(overrides: Partial<GasUtilitiesMock> = {}): GasUtilitiesMock {
  return {
    formatDate: (date: Date | string | number, _timeZone: string, format: string) => {
      const iso = new Date(date).toISOString();
      return format === "yyyy" ? iso.slice(0, 4) : iso.slice(0, 10);
    },
    sleep: (_ms: number) => {},
    base64Encode: (bytes: number[] | Uint8Array | Buffer) => Buffer.from(bytes).toString("base64"),
    ...overrides,
  };
}

/**
 * Creates a `Session` mock with configurable timezone and user email.
 */
export function createSessionMock(
  options: { timeZone?: string; email?: string } = {},
): GasSessionMock {
  const timeZone = options.timeZone ?? "America/New_York";
  const email = options.email ?? "wryenmeek@gmail.com";
  return {
    getScriptTimeZone: () => timeZone,
    getActiveUser: () => ({ getEmail: () => email }),
    getEffectiveUser: () => ({ getEmail: () => email }),
  };
}
