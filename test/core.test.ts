import { describe, expect, test } from "bun:test";
import * as path from "path";
import * as vm from "vm";
import { SparkCore as SparkCoreTs, DriveMetadata as DriveMetadataTs, SheetKit as SheetKitTs } from "../index.ts";
import * as coreCjs from "../core/index.js";
import {
  createCacheServiceMock,
  createGeminiCandidateResponse,
  createHttpResponse,
  createLoggerMock,
  createPropertiesServiceMock,
  createUrlFetchAppMock,
  createUtilitiesMock,
} from "./helpers/gas_mocks";

// Pre-read all core library files via Bun file API per CLAUDE.md standards
const coreDir = path.join(import.meta.dir, "..", "core", "src");
const coreFiles = [
  "GeminiFleet.js",
  "DriveMetadata.js",
  "DriveUtils.js",
  "SheetKit.js",
  "Harness.js",
  "SparkCore.js",
];

const coreCodeMap: Record<string, string> = {};
for (const file of coreFiles) {
  coreCodeMap[file] = await Bun.file(path.join(coreDir, file)).text();
}

// Load the compiled core modules in a Gas-compatible VM context
function loadCoreContext(mocks: Record<string, any> = {}) {
  const logger = createLoggerMock();
  const cacheService = createCacheServiceMock();
  const propertiesService = createPropertiesServiceMock();

  const context: Record<string, any> = {
    Logger: logger,
    Utilities: createUtilitiesMock(),
    CacheService: cacheService,
    PropertiesService: propertiesService,
    MimeType: {
      GOOGLE_DOCS: "application/vnd.google-apps.document",
      PDF: "application/pdf",
    },
    console,
    Date,
    Set,
    Map,
    JSON,
    Math,
    RegExp,
    parseFloat,
    parseInt,
    String,
    Number,
    Boolean,
    Array,
    Object,
    Error,
    ...mocks,
  };

  vm.createContext(context);

  for (const file of coreFiles) {
    if (coreCodeMap[file]) {
      vm.runInContext(coreCodeMap[file], context);
    }
  }

  return {
    context,
    logs: logger.logs,
    scriptCacheStore: cacheService.store,
    scriptPropsStore: propertiesService.store,
  };
}

describe("SparkCore — Shared Library Test Suite", () => {
  // -------------------------------------------------------------
  // 1. GeminiFleet
  // -------------------------------------------------------------
  describe("1. GeminiFleet", () => {
    test("isDailyQuotaError identifies daily quota exhaustion vs transient RPM rate limits", () => {
      const { context } = loadCoreContext();
      const fleet = context.GeminiFleet;

      // Daily limit signals
      expect(fleet.isDailyQuotaError(429, "Per-day limit: 0 requests")).toBe(true);
      expect(fleet.isDailyQuotaError(429, "quota metric 'generateContent requests' and limit 'generateContent requests per day' exceeded")).toBe(true);
      expect(fleet.isDailyQuotaError(429, "Resource has been exhausted: free tier per day limit reached")).toBe(true);
      expect(fleet.isDailyQuotaError(429, "RESOURCE_EXHAUSTED: daily quota exceeded")).toBe(true);

      // Transient RPM limit signals (should NOT ban model)
      expect(fleet.isDailyQuotaError(429, "Rate limit exceeded. Please wait 15s (RPM limit).")).toBe(false);
      expect(fleet.isDailyQuotaError(429, "RESOURCE_EXHAUSTED: Please retry after a brief pause")).toBe(false);

      // Other HTTP status codes
      expect(fleet.isDailyQuotaError(503, "Service unavailable")).toBe(false);
      expect(fleet.isDailyQuotaError(200, "OK")).toBe(false);
    });

    test("discoverAvailableModels filters specialized endpoints, sorts Flash-first, and uses header auth", () => {
      const mockRawModels = {
        models: [
          { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
          { name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] },
          { name: "models/imagen-3.0-generate", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-deep-research", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] },
        ],
      };

      let capturedUrl = "";
      let capturedHeaders: Record<string, string> = {};

      const { context } = loadCoreContext({
        UrlFetchApp: createUrlFetchAppMock((url, options) => {
          capturedUrl = url;
          capturedHeaders = options?.headers || {};
          return createHttpResponse(200, mockRawModels);
        }),
      });

      const discovered = context.GeminiFleet.discoverAvailableModels("test_key_123", { bypassCache: true });
      expect(discovered).toEqual([
        "gemini-3.8-flash",
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite",
        "gemini-2.5-pro",
      ]);
      expect(capturedUrl).not.toContain("?key=");
      expect(capturedHeaders["x-goog-api-key"]).toBe("test_key_123");
    });

    test("markModelDailyExhausted bans model across CacheService and ScriptProperties until reset", () => {
      const { context, scriptCacheStore, scriptPropsStore } = loadCoreContext();
      const fleet = context.GeminiFleet;

      expect(fleet.isModelDailyExhausted("gemini-2.5-flash")).toBe(false);

      fleet.markModelDailyExhausted("gemini-2.5-flash");
      expect(fleet.isModelDailyExhausted("gemini-2.5-flash")).toBe(true);
      expect(scriptCacheStore["DAILY_EXHAUSTED_gemini-2.5-flash"]).toBe("true");
      expect(scriptPropsStore["DAILY_EXHAUSTED_gemini-2.5-flash"]).toBeDefined();

      fleet.clearModelBans();
      expect(fleet.isModelDailyExhausted("gemini-2.5-flash")).toBe(false);
    });

    test("clearModelBans purges dynamically discovered model bans as well as default ladder", () => {
      const { context, scriptPropsStore } = loadCoreContext();
      const fleet = context.GeminiFleet;

      // Ban a dynamically discovered model not in DEFAULT_MODEL_LADDER
      fleet.markModelDailyExhausted("gemini-custom-experimental");
      expect(scriptPropsStore["DAILY_EXHAUSTED_gemini-custom-experimental"]).toBeDefined();

      fleet.clearModelBans();
      expect(scriptPropsStore["DAILY_EXHAUSTED_gemini-custom-experimental"]).toBeUndefined();
      expect(fleet.isModelDailyExhausted("gemini-custom-experimental")).toBe(false);
    });

    test("callGeminiAPI supports single model name string in modelOrLadder", () => {
      let requestedUrl = "";
      const { context } = loadCoreContext({
        UrlFetchApp: createUrlFetchAppMock((url) => {
          requestedUrl = url;
          return createGeminiCandidateResponse('{"result": "success"}');
        }),
      });

      const res = context.GeminiFleet.callGeminiAPI({ prompt: "Hello" }, "test_key", "gemini-2.5-pro");
      expect(res).toBeDefined();
      expect(res._modelUsed).toBe("gemini-2.5-pro");
      expect(requestedUrl).toContain("/models/gemini-2.5-pro:generateContent");
    });

    test("callGeminiAPI fast-exits immediately on HTTP 400 without failover cascade", () => {
      const callLog: string[] = [];
      const { context } = loadCoreContext({
        UrlFetchApp: createUrlFetchAppMock((url) => {
          callLog.push(url);
          return createHttpResponse(400, {
            error: { code: 400, message: "Invalid JSON payload" },
          });
        }),
      });

      const res = context.GeminiFleet.callGeminiAPI(
        { prompt: "Bad Payload" },
        "test_key",
        ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"]
      );

      expect(res).toBeNull();
      // Must terminate on first model without trying remaining ladder
      expect(callLog.length).toBe(1);
    });

    test("callGeminiAPI cascades through model ladder on 429 quota exhaustion and records _modelUsed", () => {
      const callLog: string[] = [];
      const { context } = loadCoreContext({
        UrlFetchApp: createUrlFetchAppMock((url) => {
          if (url.includes("gemini-2.5-flash:")) {
            callLog.push("gemini-2.5-flash: 429 Daily");
            return createHttpResponse(429, {
              error: { code: 429, message: "Resource has been exhausted: generateContent requests per day limit: 0" },
            });
          }
          if (url.includes("gemini-2.5-flash-lite:")) {
            callLog.push("gemini-2.5-flash-lite: 200 OK");
            return createGeminiCandidateResponse('{"doc_type": "Invoice", "confidence": 0.98}');
          }
          return createHttpResponse(500, "Unknown");
        }),
      });

      const result = context.GeminiFleet.callGeminiAPI(
        { prompt: "Classify this doc" },
        "mock_api_key",
        ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"]
      );

      expect(result).toBeDefined();
      expect(result.doc_type).toBe("Invoice");
      expect(result._modelUsed).toBe("gemini-2.5-flash-lite");
      expect(callLog).toEqual([
        "gemini-2.5-flash: 429 Daily",
        "gemini-2.5-flash-lite: 200 OK",
      ]);
    });

    test("tracks cumulative prompt/output token usage per run with unbounded default behavior", () => {
      let fetchCalls = 0;
      const usageResponses = [
        { promptTokenCount: 120, candidatesTokenCount: 45, totalTokenCount: 165 },
        { promptTokenCount: 200, candidatesTokenCount: 80, thoughtsTokenCount: 20, totalTokenCount: 300 },
        { promptTokenCount: 50, candidatesTokenCount: 10 },
      ];

      const { context } = loadCoreContext({
        UrlFetchApp: {
          fetch: () => {
            const usageMetadata = usageResponses[fetchCalls++];
            return {
              getResponseCode: () => 200,
              getContentText: () =>
                JSON.stringify({
                  candidates: [{ content: { parts: [{ text: '{"ok": true}' }] } }],
                  usageMetadata,
                }),
            };
          },
        },
      });

      // Default session tracker is unbounded and starts at zero
      const initial = context.SparkCore.getSessionTokenUsage();
      expect(initial).toEqual({
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        callCount: 0,
        maxTokens: null,
        remainingTokens: null,
        exceeded: false,
      });

      // Three consecutive calls succeed without any cap blocking them
      for (let i = 0; i < 3; i++) {
        const res = context.GeminiFleet.callGeminiAPI({ prompt: "run " + i }, "test_key", "gemini-2.5-flash");
        expect(res).toEqual({ ok: true, _modelUsed: "gemini-2.5-flash" });
      }
      expect(fetchCalls).toBe(3);

      const snapshot = context.GeminiFleet.getSessionTokenUsage();
      expect(snapshot).toEqual({
        promptTokens: 370,
        outputTokens: 155,
        totalTokens: 525,
        callCount: 3,
        maxTokens: null,
        remainingTokens: null,
        exceeded: false,
      });

      // Mutating returned snapshot does not corrupt internal counters
      snapshot.totalTokens = 999999;
      expect(context.GeminiFleet.getSessionTokenUsage().totalTokens).toBe(525);

      // Reset clears counters and preserves unbounded default when called with no args
      context.SparkCore.resetSessionTokenBudget();
      expect(context.GeminiFleet.getSessionTokenUsage()).toEqual({
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        callCount: 0,
        maxTokens: null,
        remainingTokens: null,
        exceeded: false,
      });
    });

    test("enforces session token budget cap and stops further model calls with structured result or thrown Error", () => {
      let fetchCalls = 0;
      const { context, logs } = loadCoreContext({
        UrlFetchApp: {
          fetch: () => {
            fetchCalls++;
            return {
              getResponseCode: () => 200,
              getContentText: () =>
                JSON.stringify({
                  candidates: [{ content: { parts: [{ text: '{"step": ' + fetchCalls + "}" }] } }],
                  usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 100, totalTokenCount: 300 },
                }),
            };
          },
        },
      });

      context.GeminiFleet.resetSessionTokenBudget({ maxTokensPerSession: 500 });

      // Call 1: 0 -> 300 tokens (< 500), succeeds
      const r1 = context.GeminiFleet.callGeminiAPI({ prompt: "one" }, "test_key", "gemini-2.5-flash");
      expect(r1).toEqual({ step: 1, _modelUsed: "gemini-2.5-flash" });
      expect(context.GeminiFleet.getSessionTokenUsage().remainingTokens).toBe(200);
      expect(context.GeminiFleet.getSessionTokenUsage().exceeded).toBe(false);

      // Call 2: 300 -> 600 tokens (>= 500), completes and trips the budget
      const r2 = context.GeminiFleet.callGeminiAPI({ prompt: "two" }, "test_key", "gemini-2.5-flash");
      expect(r2).toEqual({ step: 2, _modelUsed: "gemini-2.5-flash" });
      expect(context.GeminiFleet.getSessionTokenUsage().remainingTokens).toBe(0);
      expect(context.GeminiFleet.getSessionTokenUsage().exceeded).toBe(true);
      expect(fetchCalls).toBe(2);

      // Call 3: budget already exceeded -> stopped BEFORE any UrlFetchApp call with structured result
      let r3Info: any = null;
      const r3 = context.GeminiFleet.callGeminiAPI({ prompt: "three" }, "test_key", "gemini-2.5-flash", {
        onBudgetExceeded: (info: any) => {
          r3Info = info;
        },
      });
      expect(fetchCalls).toBe(2);
      expect(r3).toBeNull();
      expect(r3Info).toEqual({
        error: "TOKEN_BUDGET_EXCEEDED",
        reason: "Session token budget exceeded (600 / 500 tokens used).",
        usage: {
          promptTokens: 400,
          outputTokens: 200,
          totalTokens: 600,
          callCount: 2,
          maxTokens: 500,
          remainingTokens: 0,
          exceeded: true,
        },
      });
      expect(logs.some((l) => l.includes("[TOKEN_BUDGET_EXCEEDED]"))).toBe(true);

      // Call 4 with throwOnFailure: throws structured Error with code & usage without making a network call
      let caught: any = null;
      try {
        context.GeminiFleet.callGeminiAPI({ prompt: "four" }, "test_key", "gemini-2.5-flash", {
          throwOnFailure: true,
        });
      } catch (e) {
        caught = e;
      }
      expect(fetchCalls).toBe(2);
      expect(caught).toBeInstanceOf(Error);
      expect(caught.code).toBe("TOKEN_BUDGET_EXCEEDED");
      expect(caught.usage.totalTokens).toBe(600);
      expect(caught.usage.maxTokens).toBe(500);
    });

    test("supports isolated createTokenBudget, per-call maxTokensPerSession, mid-ladder halt, and ScriptProperties limit coercion", () => {
      const requestedModels: string[] = [];
      let callIndex = 0;
      const { context } = loadCoreContext({
        UrlFetchApp: {
          fetch: (url: string) => {
            requestedModels.push(url);
            callIndex++;
            if (callIndex === 1) {
              // Empty candidate text on model 1 that consumes 400 tokens -> trips 350-token cap before model 2
              return {
                getResponseCode: () => 200,
                getContentText: () =>
                  JSON.stringify({
                    candidates: [{ content: { parts: [] } }],
                    usageMetadata: { promptTokenCount: 350, candidatesTokenCount: 50, totalTokenCount: 400 },
                  }),
              };
            }
            return {
              getResponseCode: () => 200,
              getContentText: () =>
                JSON.stringify({
                  candidates: [{ content: { parts: [{ text: '{"ok": true}' }] } }],
                  usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 25, totalTokenCount: 75 },
                }),
            };
          },
        },
      });

      // 1. Mid-ladder halt on isolated budget: model 1 consumes 400 tokens (> 350), model 2 is never called
      const isolated = context.SparkCore.createTokenBudget("350");
      let midInfo: any = null;
      const midStop = context.GeminiFleet.callGeminiAPI(
        { prompt: "mid-ladder" },
        "test_key",
        ["gemini-2.5-flash", "gemini-2.5-pro"],
        { tokenBudget: isolated, onBudgetExceeded: (i: any) => (midInfo = i) }
      );
      expect(midStop).toBeNull();
      expect(midInfo.error).toBe("TOKEN_BUDGET_EXCEEDED");
      expect(requestedModels.length).toBe(1);
      expect(requestedModels[0]).toContain("gemini-2.5-flash");
      expect(isolated.getUsage().totalTokens).toBe(400);
      // Default session tracker remained untouched and unbounded
      expect(context.GeminiFleet.getSessionTokenUsage().totalTokens).toBe(0);

      // 2. Per-call maxTokensPerSession override against default session tracker
      const okRes = context.GeminiFleet.callGeminiAPI({ prompt: "ok" }, "test_key", "gemini-2.5-flash", {
        maxTokensPerSession: 75,
      });
      expect(okRes).toEqual({ ok: true, _modelUsed: "gemini-2.5-flash" });
      let overInfo: any = null;
      const blockedByOverride = context.GeminiFleet.callGeminiAPI({ prompt: "over" }, "test_key", "gemini-2.5-flash", {
        maxTokensPerSession: 75,
        onBudgetExceeded: (i: any) => (overInfo = i),
      });
      expect(blockedByOverride).toBeNull();
      expect(overInfo.error).toBe("TOKEN_BUDGET_EXCEEDED");
      expect(overInfo.usage.maxTokens).toBe(75);
      expect(requestedModels.length).toBe(2);

      // 3. Limit coercion edge cases (GAS PropertiesService returns strings or null -> parseInt NaN)
      expect(context.GeminiFleet.createTokenBudget(NaN).getUsage().maxTokens).toBeNull();
      expect(context.GeminiFleet.createTokenBudget("").getUsage().maxTokens).toBeNull();
      expect(context.GeminiFleet.createTokenBudget(0).isExceeded()).toBe(true);
      expect(context.GeminiFleet.createTokenBudget(-50).isExceeded()).toBe(true);
    });

    test("callDecisionsAPI tracks usage tokens and stops with TOKEN_BUDGET_EXCEEDED when budget is exhausted", () => {
      let fetchCalls = 0;
      const { context } = loadCoreContext({
        UrlFetchApp: {
          fetch: () => {
            fetchCalls++;
            return {
              getResponseCode: () => 200,
              getContentText: () =>
                JSON.stringify({
                  answers: { q1: { choice: "yes", confidence: 0.95 } },
                  usage: { promptTokenCount: 150, totalTokenCount: 150 },
                }),
            };
          },
        },
      });

      const budget = context.GeminiFleet.createTokenBudget(150);
      const first = context.GeminiFleet.callDecisionsAPI(
        "doc text",
        { q1: { type: "choice", options: [{ id: "yes" }, { id: "no" }] } },
        "test_key",
        { tokenBudget: budget }
      );
      expect(first.ok).toBe(true);
      expect(fetchCalls).toBe(1);
      expect(budget.getUsage().promptTokens).toBe(150);
      expect(budget.getUsage().outputTokens).toBe(0);
      expect(budget.isExceeded()).toBe(true);

      const second = context.GeminiFleet.callDecisionsAPI(
        "doc text 2",
        { q1: { type: "choice", options: [{ id: "yes" }, { id: "no" }] } },
        "test_key",
        { tokenBudget: budget }
      );
      expect(fetchCalls).toBe(1);
      expect(second).toEqual({
        ok: false,
        reason: "TOKEN_BUDGET_EXCEEDED",
        usage: {
          promptTokens: 150,
          outputTokens: 0,
          totalTokens: 150,
          callCount: 1,
          maxTokens: 150,
          remainingTokens: 0,
          exceeded: true,
        },
      });
    });

    test("callDecisionsAPI supports options.model override and strips models/ prefix", () => {
      const requestedModels: string[] = [];
      const { context } = loadCoreContext({
        UrlFetchApp: {
          fetch: (_url: string, opts: { payload: string }) => {
            requestedModels.push(JSON.parse(opts.payload).model);
            return {
              getResponseCode: () => 200,
              getContentText: () =>
                JSON.stringify({
                  answers: { q1: { choice: "yes", confidence: 0.92 } },
                  usage: { promptTokenCount: 40, totalTokenCount: 40 },
                }),
            };
          },
        },
      });

      const res = context.GeminiFleet.callDecisionsAPI(
        "email body",
        { q1: { type: "choice", options: [{ id: "yes" }, { id: "no" }] } },
        "test_key",
        { model: "models/gemini-decision-2" }
      );
      expect(res.ok).toBe(true);
      expect(res.model).toBe("gemini-decision-2");
      expect(requestedModels).toEqual(["gemini-decision-2"]);
    });

    test("callDecisionsAPI isolates daily quota bans per model and falls back from gemini-decision-2 on 404/429", () => {
      const requestedModels: string[] = [];
      const responses: Array<{ code: number; body: string }> = [
        { code: 404, body: "Model not found" },
        { code: 200, body: JSON.stringify({ answers: { q1: { choice: "yes", confidence: 0.91 } }, usage: {} }) },
        { code: 429, body: "Quota exceeded: requests per day" },
        { code: 200, body: JSON.stringify({ answers: { q1: { choice: "no", confidence: 0.88 } }, usage: {} }) },
      ];
      const { context } = loadCoreContext({
        UrlFetchApp: {
          fetch: (_url: string, opts: { payload: string }) => {
            requestedModels.push(JSON.parse(opts.payload).model);
            const next = responses.shift()!;
            return {
              getResponseCode: () => next.code,
              getContentText: () => next.body,
            };
          },
        },
      });

      const questions = { q1: { type: "choice", options: [{ id: "yes" }, { id: "no" }] } };

      // 404 on gemini-decision-2 automatically falls back to gemini-decision-1
      const fallback404 = context.GeminiFleet.callDecisionsAPI("input 1", questions, "test_key", {
        model: "gemini-decision-2",
      });
      expect(fallback404.ok).toBe(true);
      expect(fallback404.model).toBe("gemini-decision-1");
      expect(fallback404.usage).toEqual({});
      expect(requestedModels).toEqual(["gemini-decision-2", "gemini-decision-1"]);

      // Daily-quota 429 on gemini-decision-2 bans only gemini-decision-2 and falls back to gemini-decision-1
      const fallback429 = context.GeminiFleet.callDecisionsAPI("input 2", questions, "test_key", {
        model: "gemini-decision-2",
      });
      expect(fallback429.ok).toBe(true);
      expect(fallback429.model).toBe("gemini-decision-1");
      expect(fallback429.usage).toEqual({});
      expect(context.GeminiFleet.isModelDailyExhausted("gemini-decision-2")).toBe(true);
      expect(context.GeminiFleet.isModelDailyExhausted("gemini-decision-1")).toBe(false);
    });

    test("callDecisionsAPI skips a pre-banned primary model when a fallback is available", () => {
      const requestedModels: string[] = [];
      const { context } = loadCoreContext({
        UrlFetchApp: {
          fetch: (_url: string, opts: { payload: string }) => {
            requestedModels.push(JSON.parse(opts.payload).model);
            return {
              getResponseCode: () => 200,
              getContentText: () => JSON.stringify({ answers: { q1: { choice: "yes", confidence: 0.9 } }, usage: {} }),
            };
          },
        },
      });

      const questions = { q1: { type: "choice", options: [{ id: "yes" }, { id: "no" }] } };
      context.GeminiFleet.markModelDailyExhausted("gemini-decision-2");

      const res = context.GeminiFleet.callDecisionsAPI("input", questions, "test_key", {
        model: "gemini-decision-2",
      });
      expect(res.ok).toBe(true);
      expect(res.model).toBe("gemini-decision-1");
      expect(requestedModels).toEqual(["gemini-decision-1"]);
    });

    test("callDecisionsAPI disables fallback when options.fallbackModel is explicitly null", () => {
      const requestedModels: string[] = [];
      const { context } = loadCoreContext({
        UrlFetchApp: {
          fetch: (_url: string, opts: { payload: string }) => {
            requestedModels.push(JSON.parse(opts.payload).model);
            return {
              getResponseCode: () => 404,
              getContentText: () => "Model not found",
            };
          },
        },
      });

      const questions = { q1: { type: "choice", options: [{ id: "yes" }, { id: "no" }] } };
      const res = context.GeminiFleet.callDecisionsAPI("input", questions, "test_key", {
        model: "gemini-decision-2",
        fallbackModel: null,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("HTTP_404");
      expect(requestedModels).toEqual(["gemini-decision-2"]);
    });

    test("callDecisionsAPI does not fall back on non-404/429 HTTP errors (e.g. 500)", () => {
      const requestedModels: string[] = [];
      const { context } = loadCoreContext({
        UrlFetchApp: {
          fetch: (_url: string, opts: { payload: string }) => {
            requestedModels.push(JSON.parse(opts.payload).model);
            return {
              getResponseCode: () => 500,
              getContentText: () => "Internal server error",
            };
          },
        },
      });

      const questions = { q1: { type: "choice", options: [{ id: "yes" }, { id: "no" }] } };
      const res = context.GeminiFleet.callDecisionsAPI("input", questions, "test_key", {
        model: "gemini-decision-2",
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("HTTP_500");
      expect(requestedModels).toEqual(["gemini-decision-2"]);
    });

    test("callDecisionsAPI does not fall back on EXCEPTION", () => {
      const requestedModels: string[] = [];
      const { context } = loadCoreContext({
        UrlFetchApp: {
          fetch: (_url: string, opts: { payload: string }) => {
            requestedModels.push(JSON.parse(opts.payload).model);
            throw new Error("network timeout");
          },
        },
      });

      const questions = { q1: { type: "choice", options: [{ id: "yes" }, { id: "no" }] } };
      const res = context.GeminiFleet.callDecisionsAPI("input", questions, "test_key", {
        model: "gemini-decision-2",
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("EXCEPTION");
      expect(requestedModels).toEqual(["gemini-decision-2"]);
    });
  });

  // -------------------------------------------------------------
  // 2. DriveMetadata
  // -------------------------------------------------------------
  describe("2. DriveMetadata", () => {
    test("parseMetadata extracts Schema v1 JSON from Drive description or returns null", () => {
      const { context } = loadCoreContext();
      const meta = context.DriveMetadata;

      // Valid Schema v1
      const valid = meta.parseMetadata('{"schema_v": 1, "doc_type": "Invoice", "tags": ["Financial", "2026"]}');
      expect(valid).not.toBeNull();
      expect(valid.schema_v).toBe(1);
      expect(valid.doc_type).toBe("Invoice");
      expect(valid.tags).toEqual(["Financial", "2026"]);

      // Embedded JSON
      const embedded = meta.parseMetadata('User note:\n{"schema_v": 1, "doc_type": "Tax Form"}\nThanks!');
      expect(embedded).not.toBeNull();
      expect(embedded.doc_type).toBe("Tax Form");

      // Non-v1 / unparseable strings
      expect(meta.parseMetadata("Just a plain description")).toBeNull();
      expect(meta.parseMetadata(null)).toBeNull();
    });

    test("loads contracts.json via require when available and falls back to defaults otherwise", () => {
      const fs = require("fs");
      const path = require("path");
      const vm = require("vm");
      const src = fs.readFileSync(path.join(__dirname, "../core/src/DriveMetadata.js"), "utf8");

      const loadWithRequire = (requireFn?: (id: string) => unknown) => {
        const sandbox: Record<string, unknown> = { console, JSON, Date, Object, Array, String, Number };
        if (requireFn) sandbox.require = requireFn;
        vm.createContext(sandbox);
        vm.runInContext(src, sandbox, { filename: "DriveMetadata.js" });
        return (sandbox as any).DriveMetadata;
      };

      // 1. Dynamic require("../../contracts.json") path with custom values
      const loadedPaths: string[] = [];
      const customDm = loadWithRequire((id) => {
        loadedPaths.push(id);
        return { schema_v: 2, max_description_chars: 256 };
      });
      expect(loadedPaths).toEqual(["../../contracts.json"]);
      expect(customDm.parseMetadata('{"schema_v": 2, "doc_type": "Spec"}')).not.toBeNull();
      expect(customDm.parseMetadata('{"schema_v": 1, "doc_type": "Spec"}')).toBeNull();
      const customFormatted = customDm.formatMetadata({
        doc_type: "Spec",
        tags: Array.from({ length: 40 }, (_, i) => `Tag-${i}-PaddingValue`),
      });
      expect(JSON.parse(customFormatted).schema_v).toBe(2);
      expect(customFormatted.length).toBeLessThanOrEqual(256);

      // 2. Fallback when require is undefined (GAS / bare VM)
      const noReqDm = loadWithRequire(undefined);
      expect(noReqDm.parseMetadata('{"schema_v": 1, "doc_type": "Note"}')).not.toBeNull();
      expect(noReqDm.parseMetadata('{"schema_v": 2, "doc_type": "Note"}')).toBeNull();
      const noReqFormatted = noReqDm.formatMetadata({
        doc_type: "Note",
        tags: Array.from({ length: 120 }, (_, i) => `Tag-${i}-PaddingValue`),
      });
      expect(JSON.parse(noReqFormatted).schema_v).toBe(1);
      expect(noReqFormatted.length).toBeLessThanOrEqual(1024);

      // 3. Fallback when require throws
      const throwingDm = loadWithRequire(() => {
        throw new Error("MODULE_NOT_FOUND");
      });
      expect(throwingDm.parseMetadata('{"schema_v": 1, "doc_type": "Memo"}')).not.toBeNull();
      const throwingFormatted = throwingDm.formatMetadata({ doc_type: "Memo" });
      expect(JSON.parse(throwingFormatted).schema_v).toBe(1);
    });

    test("formatMetadata enforces schema_v, timestamp, and <= 1024 character limit", () => {
      const { context } = loadCoreContext();
      const meta = context.DriveMetadata;

      const formatted = meta.formatMetadata({
        doc_type: "Tax Form",
        tags: ["2026 Taxes", "W-2"],
        confidence: 0.99,
      });

      expect(formatted).toContain('"schema_v":1');
      expect(formatted).toContain('"updated_at"');
      expect(formatted.length).toBeLessThanOrEqual(1024);

      const parsed = JSON.parse(formatted);
      expect(parsed.doc_type).toBe("Tax Form");
      expect(parsed.schema_v).toBe(1);
    });

    test("formatMetadata preserves caller tags array without mutating in place", () => {
      const { context } = loadCoreContext();
      const meta = context.DriveMetadata;

      // Construct an oversized tags list that triggers truncation to fit <= 1024 bytes
      const originalTags = Array.from({ length: 150 }, (_, i) => `Tag-Number-${i}-Long-Category-Identifier`);
      const originalLength = originalTags.length;

      const callerData = {
        doc_type: "MassiveDocument",
        tags: originalTags,
      };

      const formatted = meta.formatMetadata(callerData);
      expect(formatted.length).toBeLessThanOrEqual(1024);

      // Caller's original tags array must remain completely untouched
      expect(callerData.tags.length).toBe(originalLength);
      expect(callerData.tags[0]).toBe("Tag-Number-0-Long-Category-Identifier");
    });

    test("isAlreadyClassified checks file object and description string for schema_v", () => {
      const { context } = loadCoreContext();
      const meta = context.DriveMetadata;

      expect(meta.isAlreadyClassified('{"schema_v": 1, "doc_type": "Invoice"}')).toBe(true);
      expect(meta.isAlreadyClassified("Random notes")).toBe(false);

      const mockFile = {
        getDescription: () => '{"schema_v": 1, "tags": ["Archival"]}',
      };
      expect(meta.isAlreadyClassified(mockFile)).toBe(true);
    });

    test("updateFileMetadata updates Drive file description", () => {
      let savedDescription = "";
      const { context } = loadCoreContext({
        DriveApp: {
          getFileById: (_id: string) => ({
            getId: () => "test_file_id",
            setDescription: (d: string) => {
              savedDescription = d;
            },
          }),
        },
      });

      const result = context.DriveMetadata.updateFileMetadata("test_file_id", {
        doc_type: "Invoice",
        tags: ["Receipts"],
      });

      expect(result).toContain('"schema_v":1');
      expect(savedDescription).toContain('"doc_type":"Invoice"');
    });
  });

  // -------------------------------------------------------------
  // 3. DriveUtils
  // -------------------------------------------------------------
  describe("3. DriveUtils", () => {
    test("extractFileId extracts 25+ char ID from diverse Google Drive URL patterns", () => {
      const { context } = loadCoreContext();
      const utils = context.DriveUtils;

      expect(utils.extractFileId("https://docs.google.com/document/d/1gYEGX8SMZ0tQd4pLB6MgWnYROOAn1A6uHXgmwp0HI9U/edit")).toBe("1gYEGX8SMZ0tQd4pLB6MgWnYROOAn1A6uHXgmwp0HI9U");
      expect(utils.extractFileId("https://drive.google.com/drive/folders/1XQyRsEx8gQl8idUv_UhfRMYxS9dIx0tk")).toBe("1XQyRsEx8gQl8idUv_UhfRMYxS9dIx0tk");
      expect(utils.extractFileId("1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA")).toBe("1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA");
      expect(utils.extractFileId("short-id")).toBeNull();
      expect(utils.extractFileId("")).toBeNull();
    });

    test("createDocInFolder creates Google Doc and moves to folder without MIME type error", () => {
      let docCreatedName = "";
      let docText = "";
      let movedToTarget = false;

      const mockFolder = {
        getId: () => "target_folder_id",
        addFile: () => {},
      };

      const { context } = loadCoreContext({
        DocumentApp: {
          create: (name: string) => ({
            getId: () => "mock_doc_123",
            getName: () => name,
            getBody: () => ({
              setText: (txt: string) => {
                docText = txt;
              },
            }),
            saveAndClose: () => {
              docCreatedName = name;
            },
          }),
        },
        DriveApp: {
          getFileById: (_id: string) => ({
            getId: () => "mock_doc_123",
            moveTo: (dest: any) => {
              if (dest === mockFolder) movedToTarget = true;
            },
          }),
        },
      });

      const file = context.DriveUtils.createDocInFolder("Test Doc", "Sample content", mockFolder);
      expect(file).toBeDefined();
      expect(docCreatedName).toBe("Test Doc");
      expect(docText).toBe("Sample content");
      expect(movedToTarget).toBe(true);
    });

    test("createDocInFolder resolves string folder ID via DriveApp.getFolderById", () => {
      let resolvedFolderId = "";
      let movedToResolvedFolder = false;

      const mockFolder = {
        getId: () => "string_folder_id_xyz",
      };

      const { context } = loadCoreContext({
        DocumentApp: {
          create: (name: string) => ({
            getId: () => "mock_doc_456",
            getName: () => name,
            getBody: () => ({
              setText: () => {},
            }),
            saveAndClose: () => {},
          }),
        },
        DriveApp: {
          getFileById: (_id: string) => ({
            getId: () => "mock_doc_456",
            moveTo: (dest: any) => {
              if (dest === mockFolder) movedToResolvedFolder = true;
            },
          }),
          getFolderById: (id: string) => {
            resolvedFolderId = id;
            return mockFolder;
          },
        },
      });

      context.DriveUtils.createDocInFolder("String Folder Doc", "content", "string_folder_id_xyz");
      expect(resolvedFolderId).toBe("string_folder_id_xyz");
      expect(movedToResolvedFolder).toBe(true);
    });

    test("crawlFolderTree discovers files recursively using BFS and respects maxDepth", () => {
      const fileA = { getId: () => "file_a", getName: () => "A.pdf", getMimeType: () => "application/pdf" };
      const fileB = { getId: () => "file_b", getName: () => "B.docx", getMimeType: () => "application/vnd.google-apps.document" };

      const subFolder = {
        getId: () => "sub_1",
        getName: () => "Sub 1",
        getFiles: () => {
          let yielded = false;
          return {
            hasNext: () => !yielded,
            next: () => {
              yielded = true;
              return fileB;
            },
          };
        },
        getFolders: () => ({ hasNext: () => false, next: () => null }),
      };

      const rootFolder = {
        getId: () => "root",
        getName: () => "Root",
        getFiles: () => {
          let yielded = false;
          return {
            hasNext: () => !yielded,
            next: () => {
              yielded = true;
              return fileA;
            },
          };
        },
        getFolders: () => {
          let yielded = false;
          return {
            hasNext: () => !yielded,
            next: () => {
              yielded = true;
              return subFolder;
            },
          };
        },
      };

      const { context } = loadCoreContext({
        DriveApp: {
          getFolderById: (_id: string) => rootFolder,
        },
      });

      const discovered = context.DriveUtils.crawlFolderTree(rootFolder, { maxDepth: 3 });
      expect(discovered.length).toBe(2);
      expect(discovered.map((f: any) => f.getId())).toEqual(["file_a", "file_b"]);
    });

    test("extractFileTextSnippet handles Docs and PDFs within word limits", () => {
      const mockDoc = {
        getId: () => "doc_1",
        getMimeType: () => "application/vnd.google-apps.document",
      };

      const { context } = loadCoreContext({
        DocumentApp: {
          openById: (_id: string) => ({
            getBody: () => ({
              getText: () => "The quick brown fox jumps over the lazy dog. Additional sentence for testing snippet bounds.",
            }),
          }),
        },
      });

      const snippet = context.DriveUtils.extractFileTextSnippet(mockDoc, 5);
      expect(snippet).toContain("The quick brown fox jumps");
      expect(snippet).toContain("[TRUNCATED at 5 words]");
    });

    test("DriveUtils hierarchy helpers filter excluded folders, titles, and resolve parent IDs", () => {
      const { context } = loadCoreContext();
      const du = context.DriveUtils;

      // getPrimaryParentId & isFolderExcluded
      const createMockFile = (parentId: string) => ({
        getParents: () => {
          let hasNext = true;
          return {
            hasNext: () => hasNext,
            next: () => {
              hasNext = false;
              return { getId: () => parentId };
            },
          };
        },
      });

      const mockFileWithParent = createMockFile("folder_abc");
      expect(du.getPrimaryParentId(mockFileWithParent)).toBe("folder_abc");
      expect(du.getPrimaryParentId(null)).toBe("root");
      expect(du.getPrimaryParentId({ getParents: () => ({ hasNext: () => false }) })).toBe("root");

      // isFolderExcluded
      expect(du.isFolderExcluded(createMockFile("folder_abc"), ["folder_xyz", "folder_abc"])).toBe(true);
      expect(du.isFolderExcluded(createMockFile("folder_abc"), ["folder_xyz"])).toBe(false);
      expect(du.isFolderExcluded(null, ["folder_abc"])).toBe(false);

      // isTitleExcluded
      expect(du.isTitleExcluded("Receipt_2026_01.pdf", ["receipt", "invoice"])).toBe(true);
      expect(du.isTitleExcluded("Quarterly_Report.docx", ["receipt", "invoice"])).toBe(false);
      expect(du.isTitleExcluded("", ["receipt"])).toBe(false);
    });

    test("DriveUtils.isFolderExcluded walks nested ancestors, guards root/cycles, and caches lookups", () => {
      const { context } = loadCoreContext();
      const du = context.DriveUtils;

      const makeIterator = (items: any[]) => {
        let idx = 0;
        return {
          hasNext: () => idx < items.length,
          next: () => items[idx++],
        };
      };

      let getParentsCalls = 0;
      const makeFolder = (id: string, parents: any[] = []) => ({
        getId: () => id,
        getParents: () => {
          getParentsCalls++;
          return makeIterator(parents);
        },
      });

      const makeFile = (parents: any[]) => ({
        getParents: () => makeIterator(parents),
      });

      // Nested grandchild subfolder: file -> child -> parent -> grandparent (excluded)
      const rootFolder = makeFolder("root", []);
      const excludedGrandparent = makeFolder("excluded_gp", [rootFolder]);
      const parentFolder = makeFolder("parent_1", [excludedGrandparent]);
      const childFolder = makeFolder("child_1", [parentFolder]);

      expect(du.isFolderExcluded(makeFile([childFolder]), ["excluded_gp"])).toBe(true);
      const callsAfterFirst = getParentsCalls;
      expect(callsAfterFirst).toBeGreaterThan(0);

      // Cached lookup: calling again for another file in the same child folder should not re-walk ancestors
      expect(du.isFolderExcluded(makeFile([childFolder]), ["excluded_gp"])).toBe(true);
      expect(getParentsCalls).toBe(callsAfterFirst);

      // Root guard: even if "root" is listed in excludedFolderIds, it must not match/over-exclude
      const safeFolder = makeFolder("safe_1", [rootFolder]);
      expect(du.isFolderExcluded(makeFile([rootFolder]), ["root"])).toBe(false);
      expect(du.isFolderExcluded(makeFile([safeFolder]), ["root"])).toBe(false);

      // Cycle guard: cyclic folders must terminate without infinite recursion
      const cycleA: any = { getId: () => "cycle_a" };
      const cycleB: any = { getId: () => "cycle_b", getParents: () => makeIterator([cycleA]) };
      cycleA.getParents = () => makeIterator([cycleB]);
      expect(du.isFolderExcluded(makeFile([cycleA]), ["excluded_gp"])).toBe(false);

      // Transient getParents() failure must not poison the exclusion cache with false
      let throwOnce = true;
      const flakyChild = {
        getId: () => "flaky_child",
        getParents: () => {
          if (throwOnce) {
            throwOnce = false;
            throw new Error("Transient Drive error");
          }
          return makeIterator([excludedGrandparent]);
        },
      };
      expect(du.isFolderExcluded(makeFile([flakyChild]), ["excluded_gp"])).toBe(false);
      expect(du.isFolderExcluded(makeFile([flakyChild]), ["excluded_gp"])).toBe(true);
    });

    test("extractFileTextSnippet handles Google Slides shapes extraction", () => {
      const mockSlide = {
        getId: () => "pres_1",
        getMimeType: () => "application/vnd.google-apps.presentation",
      };

      const { context } = loadCoreContext({
        SlidesApp: {
          openById: (_id: string) => ({
            getSlides: () => [
              {
                getShapes: () => [
                  { getText: () => ({ asString: () => "Welcome to Slide 1" }) },
                  { getText: () => ({ asString: () => "Key Architecture Objectives" }) },
                ],
              },
            ],
          }),
        },
      });

      const text = context.DriveUtils.extractFileTextSnippet(mockSlide, 10);
      expect(text).toContain("Welcome to Slide 1");
      expect(text).toContain("Key Architecture Objectives");
    });

    test("isFolderExcluded logs [WARN] via Logger.log when getParents throws", () => {
      const { context, logs } = loadCoreContext();
      const throwingFile = {
        getParents: () => {
          throw new Error("Drive permission denied");
        },
      };

      const excluded = context.DriveUtils.isFolderExcluded(throwingFile, ["folder_abc"]);
      expect(excluded).toBe(false);
      expect(logs.some((msg) => msg.includes("[WARN]") && msg.includes("Drive permission denied"))).toBe(true);
    });
  });

  // -------------------------------------------------------------
  // 4. SheetKit
  // -------------------------------------------------------------
  describe("4. SheetKit", () => {
    test("normalizeYearOrDateCell and helpers sanitize float years and Excel serial dates", () => {
      const { context } = loadCoreContext();
      const kit = context.SheetKit;

      expect(kit.normalizeYear("2025.0")).toBe("2025");
      expect(kit.normalizeYear(2025.0)).toBe("2025");
      expect(kit.normalizeYear("46241.0")).toBe("2026");
      expect(kit.normalizeDate("46237.0")).toBe("2026-08-03");

      const d = new Date("2026-11-07T12:00:00Z");
      expect(kit.normalizeYear(d)).toBe("2026");
      expect(kit.normalizeDate(d)).toBe("2026-11-07");
    });

    test("getQueuedFileIds extracts unique File IDs and ignores URLs and empty rows", () => {
      const mockSheet = {
        getLastRow: () => 4,
        getRange: () => ({
          getValues: () => [
            ["https://docs.google.com/document/d/1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8/edit"],
            ["1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA"],
            [""],
          ],
        }),
      };

      const { context } = loadCoreContext();
      const ids = context.SheetKit.getQueuedFileIds(mockSheet, 1);
      expect(Array.from(ids)).toEqual([
        "1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8",
        "1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA",
      ]);
    });

    test("applyApprovedTaxonomyMerges maps historical aliases to canonical terms", () => {
      const { context } = loadCoreContext();
      const kit = context.SheetKit;

      const mergeMap = {
        "TTRPG Players": "TTRPG Players & Game Masters",
        "TTRPG Campaign Players": "TTRPG Players & Game Masters",
        "Receipt": "Invoice / Receipt",
      };

      const merged = kit.applyApprovedTaxonomyMerges(
        ["TTRPG Players", "TTRPG Campaign Players", "Game Design", "Receipt"],
        mergeMap
      );

      expect(merged).toEqual([
        "TTRPG Players & Game Masters",
        "Game Design",
        "Invoice / Receipt",
      ]);
    });

    test("batchAppendRows writes rows in chunked batches, tracks offsets, and expands grid", () => {
      let appendedRanges: any[] = [];
      let currentRowCount = 10;
      let insertedRows: { afterIndex: number; count: number }[] = [];

      const mockSheet = {
        getLastRow: () => currentRowCount,
        getMaxRows: () => 15,
        insertRowsAfter: (afterIndex: number, count: number) => {
          insertedRows.push({ afterIndex, count });
          currentRowCount += count;
        },
        getRange: (startRow: number, startCol: number, numRows: number, numCols: number) => ({
          setValues: (vals: any[][]) => {
            appendedRanges.push({ startRow, startCol, numRows, numCols, vals });
            currentRowCount = Math.max(currentRowCount, startRow + numRows - 1);
          },
        }),
      };

      const { context } = loadCoreContext();
      const rows = [
        ["A1", "B1"],
        ["A2", "B2"],
        ["A3", "B3"],
        ["A4", "B4"],
        ["A5", "B5"],
        ["A6", "B6"],
        ["A7", "B7"],
        ["A8", "B8"],
      ];

      // 8 rows starting at row 11 -> needs rows through row 18.
      // maxRows is 15, so it must call insertRowsAfter(15, 3) to expand grid.
      const count = context.SheetKit.batchAppendRows(mockSheet, rows, 3);
      expect(count).toBe(8);
      expect(insertedRows.length).toBe(1);
      expect(insertedRows[0]).toEqual({ afterIndex: 15, count: 3 });
      expect(appendedRanges.length).toBe(3);
      expect(appendedRanges[0].startRow).toBe(11);
      expect(appendedRanges[0].vals.length).toBe(3);
      expect(appendedRanges[1].startRow).toBe(14);
      expect(appendedRanges[1].vals.length).toBe(3);
      expect(appendedRanges[2].startRow).toBe(17);
      expect(appendedRanges[2].vals.length).toBe(2);
    });

    test("deduplicateRowsByColumn removes duplicate rows by extracted ID from bottom to top", () => {
      const deletedRowIndices: number[] = [];
      const mockSheet = {
        getLastRow: () => 5,
        deleteRow: (idx: number) => {
          deletedRowIndices.push(idx);
        },
        getRange: (_startRow: number, _col: number, _numRows: number, _numCols: number) => ({
          getValues: () => [
            ["https://docs.google.com/document/d/1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8/edit"], // row 2: ID 1
            ["https://docs.google.com/document/d/1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA/edit"], // row 3: ID 2
            ["https://docs.google.com/document/d/1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8/view"], // row 4: duplicate ID 1
            ["https://docs.google.com/document/d/1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA/edit"], // row 5: duplicate ID 2
          ],
        }),
      };

      const { context } = loadCoreContext();
      const deletedCount = context.SheetKit.deduplicateRowsByColumn(mockSheet, 1, { startRow: 2, extractId: true });
      expect(deletedCount).toBe(2);
      // Deletions must occur bottom-to-top (row 5, then row 4)
      expect(deletedRowIndices).toEqual([5, 4]);
    });

    test("normalizeDateColumn and backfillEmptyCells perform in-place column hygiene", () => {
      let updatedDates: any[][] = [];
      const mockDateSheet = {
        getLastRow: () => 4,
        getRange: (_r: number, _c: number, _nr: number, _nc: number) => ({
          getValues: () => [
            ["2025.0"],
            ["46241.0"],
            ["2024"],
          ],
          setValues: (v: any[][]) => {
            updatedDates = v;
          },
        }),
      };

      const { context } = loadCoreContext();
      const count = context.SheetKit.normalizeDateColumn(mockDateSheet, 1, { startRow: 2, fullDate: false });
      expect(count).toBe(2);
      expect(updatedDates).toEqual([["2025"], ["2026"], ["2024"]]);

      // backfillEmptyCells
      let updatedBackfills: any[][] = [];
      const mockBackfillSheet = {
        getLastRow: () => 3,
        getRange: (_r: number, _c: number, _nr: number, _nc: number) => ({
          getValues: () => [
            ["Leadership", ""],
            ["Engineering", "Existing Description"],
          ],
          setValues: (v: any[][]) => {
            updatedBackfills = v;
          },
        }),
      };

      const backfillCount = context.SheetKit.backfillEmptyCells(mockBackfillSheet, 2, {
        startRow: 2,
        keyColIndex: 1,
        defaultValueFn: (term: string) => `Subject domain for ${term}`,
      });
      expect(backfillCount).toBe(1);
      expect(updatedBackfills).toEqual([
        ["Leadership", "Subject domain for Leadership"],
        ["Engineering", "Existing Description"],
      ]);
    });
  });

  // -------------------------------------------------------------
  // 5. Harness
  // -------------------------------------------------------------
  describe("5. Harness", () => {
    test("createExecutionBudget tracks elapsed time and detects expiring budget", () => {
      const { context } = loadCoreContext();
      const harness = context.Harness;

      // Budget of 100ms
      const budget = harness.createExecutionBudget(100);
      expect(budget.isTimeExpiring()).toBe(false);
      expect(budget.maxRunTimeMs).toBe(100);
      expect(budget.getElapsedMs()).toBeGreaterThanOrEqual(0);
      expect(budget.getRemainingMs()).toBeLessThanOrEqual(100);
    });

    test("dispatchError formats error and optionally sends email", () => {
      let emailSent = false;
      let emailSubject = "";

      const { context, logs } = loadCoreContext({
        MailApp: {
          sendEmail: (to: string, subj: string, _body: string) => {
            if (to === "admin@example.com") {
              emailSent = true;
              emailSubject = subj;
            }
          },
        },
      });

      const formatted = context.Harness.dispatchError(
        "ReceiptIngestion",
        new Error("Gmail quota exceeded"),
        { notificationEmail: "admin@example.com" }
      );

      expect(formatted).toContain("[PIPELINE_ERROR] ReceiptIngestion");
      expect(formatted).toContain("Gmail quota exceeded");
      expect(emailSent).toBe(true);
      expect(emailSubject).toBe("[ALERT] Pipeline Error: ReceiptIngestion");
      expect(logs.some((l: string) => l.includes("[PIPELINE_ERROR]"))).toBe(true);
    });

    test("safeExecute executes safely with fallback on error", () => {
      const { context } = loadCoreContext();
      const harness = context.Harness;

      const success = harness.safeExecute("TestOp", () => 42, 0);
      expect(success).toBe(42);

      const failed = harness.safeExecute(
        "FailingOp",
        () => {
          throw new Error("Boom");
        },
        -1,
        { silent: true }
      );
      expect(failed).toBe(-1);
    });

    test("Harness trigger management methods clear and install triggers idempotently", () => {
      let deletedTriggers: any[] = [];
      let installedTrigger: any = null;

      const mockTriggers = [
        { getHandlerFunction: () => "handlerA" },
        { getHandlerFunction: () => "handlerB" },
      ];

      const { context } = loadCoreContext({
        ScriptApp: {
          getProjectTriggers: () => mockTriggers,
          deleteTrigger: (t: any) => {
            deletedTriggers.push(t);
          },
          newTrigger: (handler: string) => ({
            timeBased: () => ({
              everyDays: (_days: number) => ({
                atHour: (h: number) => ({
                  nearMinute: (m: number) => ({
                    create: () => {
                      installedTrigger = { type: "daily", handler, hour: h, minute: m };
                      return installedTrigger;
                    },
                  }),
                }),
              }),
              everyMinutes: (mins: number) => ({
                create: () => {
                  installedTrigger = { type: "interval", handler, intervalMinutes: mins };
                  return installedTrigger;
                },
              }),
              onWeekDay: (day: any) => ({
                atHour: (h: number) => ({
                  create: () => {
                    installedTrigger = { type: "weekly", handler, day, hour: h };
                    return installedTrigger;
                  },
                }),
              }),
            }),
          }),
        },
      });

      const harness = context.Harness;

      // clearTriggers
      const cleared = harness.clearTriggers("handlerA");
      expect(cleared).toBe(1);

      // installDailyTrigger
      harness.installDailyTrigger("dailyScan", 8, 30);
      expect(installedTrigger).toEqual({ type: "daily", handler: "dailyScan", hour: 8, minute: 30 });

      // installIntervalTrigger
      harness.installIntervalTrigger("crawlLoop", 15);
      expect(installedTrigger).toEqual({ type: "interval", handler: "crawlLoop", intervalMinutes: 15 });

      // installWeeklyTrigger
      harness.installWeeklyTrigger("weeklyDigest", "MONDAY", 9);
      expect(installedTrigger).toEqual({ type: "weekly", handler: "weeklyDigest", day: "MONDAY", hour: 9 });
    });

    test("createTaskAlert and sendEmailDigest dispatch tasks and emails safely", () => {
      let taskInserted: any = null;
      let emailDispatched: any = null;

      const { context } = loadCoreContext({
        Tasks: {
          newTask: () => ({}),
          Tasks: {
            insert: (task: any, listId: string) => {
              taskInserted = { task, listId };
              return task;
            },
          },
        },
        GmailApp: {
          sendEmail: (to: string, subj: string, body: string, opts: any) => {
            emailDispatched = { to, subj, body, opts };
          },
        },
      });

      const harness = context.Harness;

      // createTaskAlert
      const task = harness.createTaskAlert("Urgent Task", "Check queue immediately", { dueDays: 2 });
      expect(task).toBeDefined();
      expect(taskInserted.task.title).toBe("Urgent Task");
      expect(taskInserted.task.notes).toBe("Check queue immediately");

      // sendEmailDigest
      const sent = harness.sendEmailDigest({
        recipient: "user@example.com",
        subject: "Review Digest",
        body: "3 items pending review",
      });
      expect(sent).toBe(true);
      expect(emailDispatched.to).toBe("user@example.com");
      expect(emailDispatched.subj).toBe("Review Digest");
    });
  });

  // -------------------------------------------------------------
  // 6. SparkCore Facade
  // -------------------------------------------------------------
  describe("6. SparkCore Facade", () => {
    test("SparkCore binds all subsystems and provides direct convenience facades", () => {
      const { context } = loadCoreContext();
      const sc = context.SparkCore;

      expect(sc.version).toBe("1.0.0");
      expect(sc.GeminiFleet).toBeDefined();
      expect(sc.DriveMetadata).toBeDefined();
      expect(sc.DriveUtils).toBeDefined();
      expect(sc.SheetKit).toBeDefined();
      expect(sc.Harness).toBeDefined();

      // Check model ladder property getter
      expect(Array.isArray(sc.DEFAULT_MODEL_LADDER)).toBe(true);
      expect(sc.DEFAULT_MODEL_LADDER.length).toBe(10);
      expect(sc.DEFAULT_MODEL_LADDER[0]).toBe("gemini-3.8-flash");

      // Check direct convenience methods
      expect(typeof sc.callGeminiAPI).toBe("function");
      expect(typeof sc.discoverAvailableModels).toBe("function");
      expect(typeof sc.getDynamicModelLadder).toBe("function");
      expect(typeof sc.isModelDailyExhausted).toBe("function");
      expect(typeof sc.markModelDailyExhausted).toBe("function");
      expect(typeof sc.parseMetadata).toBe("function");
      expect(typeof sc.formatMetadata).toBe("function");
      expect(typeof sc.extractFileId).toBe("function");
      expect(typeof sc.getPrimaryParentId).toBe("function");
      expect(typeof sc.isFolderExcluded).toBe("function");
      expect(typeof sc.isTitleExcluded).toBe("function");
      expect(typeof sc.normalizeYearOrDateCell).toBe("function");
      expect(typeof sc.deduplicateRowsByColumn).toBe("function");
      expect(typeof sc.normalizeDateColumn).toBe("function");
      expect(typeof sc.backfillEmptyCells).toBe("function");
      expect(typeof sc.createExecutionBudget).toBe("function");
      expect(typeof sc.clearTriggers).toBe("function");
      expect(typeof sc.installDailyTrigger).toBe("function");
      expect(typeof sc.installIntervalTrigger).toBe("function");
      expect(typeof sc.installWeeklyTrigger).toBe("function");
      expect(typeof sc.createTaskAlert).toBe("function");
      expect(typeof sc.sendEmailDigest).toBe("function");
    });
  });

  // -------------------------------------------------------------
  // 7. 22 Code Review Remediation Regression Tests
  // -------------------------------------------------------------
  describe("7. 22 Code Review Remediation Regressions", () => {
    test("#01 Regression: Direct Node/Bun CommonJS and TS imports work without ReferenceError", () => {
      // TS direct import
      expect(SparkCoreTs.version).toBe("1.0.0");
      expect(typeof SparkCoreTs.parseMetadata).toBe("function");
      expect(typeof SparkCoreTs.normalizeYear).toBe("function");
      expect(typeof SparkCoreTs.extractFileId).toBe("function");

      // CJS direct import
      expect(coreCjs.SparkCore).toBeDefined();
      expect(coreCjs.SparkCore.version).toBe("1.0.0");
      expect(coreCjs.SparkCore.DriveMetadata).toBeDefined();
      expect(coreCjs.SparkCore.SheetKit).toBeDefined();

      // Call facade without global scope pollution
      const parsed = coreCjs.SparkCore.parseMetadata('{"schema_v": 1, "status": "ok"}');
      expect(parsed).toEqual({ schema_v: 1, status: "ok" });
      const yr = coreCjs.SparkCore.normalizeYear("2026.0");
      expect(yr).toBe("2026");
      const id = coreCjs.SparkCore.extractFileId(
        "https://drive.google.com/file/d/1234567890123456789012345/view"
      );
      expect(id).toBe("1234567890123456789012345");
    });

    test("#06 Regression: DriveUtils snippet extraction windowing prevents heap OOM on huge text", () => {
      const { context } = loadCoreContext();
      const du = context.DriveUtils;

      // Generate a large 500,000 char string
      const largeText = "word ".repeat(100000);
      const fakeFile = {
        getId: () => "large_doc_123",
        getName: () => "LargeDoc.txt",
        getMimeType: () => "text/plain",
        getBlob: () => ({
          getDataAsString: () => largeText,
        }),
      };

      const snippet = du.extractFileTextSnippet(fakeFile, 50);
      expect(snippet).toContain("... [TRUNCATED at 50 words]");
      const words = snippet.replace(/\n\.\.\. \[TRUNCATED at 50 words\]/, "").split(/\s+/);
      expect(words.length).toBe(50);
    });

    test("#07 Regression: GeminiFleet safety filter fast-exit and time budget expiration", () => {
      let callCount = 0;
      const mockUrlFetch = createUrlFetchAppMock(() => {
        callCount++;
        return createHttpResponse(200, {
          candidates: [
            {
              finishReason: "SAFETY",
              content: { parts: [{ text: "" }] },
            },
          ],
        });
      });

      const { context } = loadCoreContext({ UrlFetchApp: mockUrlFetch });
      const fleet = context.GeminiFleet;

      // Pass ladder with 2 models: gemini-2.5-flash and gemini-2.5-pro
      const result = fleet.callGeminiAPI(
        { contents: [] },
        "test-key",
        ["gemini-2.5-flash", "gemini-2.5-pro"]
      );
      expect(result).toBeDefined();
      expect(result.error).toBe("BLOCKED_BY_SAFETY");
      expect(result.reason).toBe("SAFETY");
      // Must not cascade/rotate through gemini-2.5-pro!
      expect(callCount).toBe(1);

      // Check time budget expiration
      let calledAfterExpired = false;
      const expiredMock = createUrlFetchAppMock(() => {
        calledAfterExpired = true;
        return createHttpResponse(200, "{}");
      });
      const { context: expiredCtx } = loadCoreContext({ UrlFetchApp: expiredMock });
      const expResult = expiredCtx.GeminiFleet.callGeminiAPI(
        { contents: [] },
        "test-key",
        ["gemini-2.5-flash"],
        {
          isTimeExpiring: () => true,
        }
      );
      expect(expResult).toBeNull();
      expect(calledAfterExpired).toBe(false);
    });

    test("#10 Regression: GeminiFleet parses JSON inside code blocks surrounded by conversational prelude/coda", () => {
      const mockUrlFetch = createUrlFetchAppMock(() =>
        createGeminiCandidateResponse(
          'Here is the requested extraction result:\n```json\n{\n  "vendor": "Acme Store",\n  "total": 42.50\n}\n```\nLet me know if you need anything else!',
        ),
      );

      const { context } = loadCoreContext({ UrlFetchApp: mockUrlFetch });
      const result = context.GeminiFleet.callGeminiAPI({ contents: [] }, "test-key");
      expect(result).toBeDefined();
      expect(result.vendor).toBe("Acme Store");
      expect(result.total).toBe(42.5);
    });

    test("#11 Regression: SheetKit expands columns if rows have more columns than current sheet width", () => {
      const { context } = loadCoreContext();
      const sk = context.SheetKit;

      let insertColsCalled = false;
      let insertedCount = 0;
      let setValuesData: any[][] = [];

      const mockSheet = {
        getLastRow: () => 10,
        getMaxRows: () => 100,
        getMaxColumns: () => 5,
        insertRowsAfter: () => {},
        insertColumnsAfter: (_start: number, count: number) => {
          insertColsCalled = true;
          insertedCount = count;
        },
        getRange: (_r: number, _c: number, _numR: number, _numC: number) => ({
          setValues: (vals: any[][]) => {
            setValuesData = vals;
          },
        }),
      };

      // Row with 8 columns when sheet max columns is 5
      const wideRows = [["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"]];

      const appended = sk.batchAppendRows(mockSheet, wideRows);
      expect(appended).toBe(1);
      expect(insertColsCalled).toBe(true);
      expect(insertedCount).toBe(3); // 8 - 5 = 3 columns expanded
      expect(setValuesData[0]!.length).toBe(8);
    });

    test("#12 Regression: SheetKit formula injection sanitization prefixes formula triggers (=, +, -, @)", () => {
      const { context } = loadCoreContext();
      const sk = context.SheetKit;

      expect(sk.sanitizeCellValue("=SUM(A1:A10)")).toBe("'=SUM(A1:A10)");
      expect(sk.sanitizeCellValue("+cmd|' /C calc'!A0")).toBe("'+cmd|' /C calc'!A0");
      expect(sk.sanitizeCellValue("-1+1")).toBe("'-1+1");
      expect(sk.sanitizeCellValue("@ATTACK")).toBe("'@ATTACK");
      expect(sk.sanitizeCellValue("Normal text")).toBe("Normal text");
      expect(sk.sanitizeCellValue(12345)).toBe(12345);

      let appendedValues: any[][] = [];
      const mockSheet = {
        getLastRow: () => 1,
        getMaxRows: () => 10,
        getMaxColumns: () => 10,
        getRange: () => ({
          setValues: (vals: any[][]) => {
            appendedValues = vals;
          },
        }),
      };

      sk.batchAppendRows(mockSheet, [["=1+1", "@calc", "Safe"]]);
      expect(appendedValues[0]![0]).toBe("'=1+1");
      expect(appendedValues[0]![1]).toBe("'@calc");
      expect(appendedValues[0]![2]).toBe("Safe");
    });

    test("#13 Regression: GeminiFleet strips models/ prefix from model name in URLs", () => {
      let requestedUrl = "";
      const mockUrlFetch = createUrlFetchAppMock((url) => {
        requestedUrl = url;
        return createGeminiCandidateResponse('{"status":"ok"}');
      });

      const { context } = loadCoreContext({ UrlFetchApp: mockUrlFetch });
      context.GeminiFleet.callGeminiAPI({ contents: [] }, "test-key", "models/gemini-2.5-flash");

      expect(requestedUrl).toBe(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
      );
      expect(requestedUrl).not.toContain("models/models/");
    });

    test("#14 Regression: DriveMetadata strictly requires schema_v === 1 in parseMetadata", () => {
      const { context } = loadCoreContext();
      const dm = context.DriveMetadata;

      // Random JSON object lacking schema_v should return null
      expect(dm.parseMetadata('{"title": "Non-Schema Notes"}')).toBeNull();
      expect(dm.parseMetadata('{"schema_v": 2, "title": "Future Schema"}')).toBeNull();

      // Valid schema_v === 1 JSON
      const valid = dm.parseMetadata('{"schema_v": 1, "tags": ["reference"]}');
      expect(valid).toEqual({ schema_v: 1, tags: ["reference"] });
    });

    test("#16 Regression: SheetKit normalizes ISO date strings to year or date", () => {
      const { context } = loadCoreContext();
      const sk = context.SheetKit;

      expect(sk.normalizeYear("2025-08-15")).toBe("2025");
      expect(sk.normalizeDate("2025-08-15")).toBe("2025-08-15");
      expect(sk.normalizeYear("2026/04/01")).toBe("2026");
      expect(sk.normalizeDate("2026/04/01")).toBe("2026-04-01");
    });

    test("#18 Regression: GeminiFleet dynamically orders discovered models by ladder priority", () => {
      const mockDiscovered = {
        models: [
          { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
        ],
      };

      const mockUrlFetch = createUrlFetchAppMock(() => createHttpResponse(200, mockDiscovered));

      const { context } = loadCoreContext({ UrlFetchApp: mockUrlFetch });
      const discovered = context.GeminiFleet.discoverAvailableModels("key");

      // Flash must be sorted ahead of Flash-Lite, which is sorted ahead of Pro
      expect(discovered[0]).toBe("gemini-2.5-flash");
      expect(discovered[1]).toBe("gemini-2.5-flash-lite");
      expect(discovered[2]).toBe("gemini-2.5-pro");
    });

    test("#22 Regression: DriveMetadata trims tags down to 0 tags when necessary to fit 1024 bytes", () => {
      const { context } = loadCoreContext();
      const dm = context.DriveMetadata;

      // 930 character description string with 1 large tag that pushes past 1024
      const largeNote = "A".repeat(930);
      const data = {
        schema_v: 1,
        note: largeNote,
        tags: ["VeryLongTagNameToTrim"],
      };

      const formatted = dm.formatMetadata(data);
      expect(formatted.length).toBeLessThanOrEqual(1024);
      const parsed = JSON.parse(formatted);
      expect(parsed.tags.length).toBe(0); // Successfully trimmed down to 0 tags
    });
  });

  // -------------------------------------------------------------
  // 8. Pre-Update Behavior Regression Tests
  // -------------------------------------------------------------
  describe("8. Pre-Update Behavior Regression Tests", () => {
    test("getDynamicModelLadder filters banned models and falls back to primary model when all are banned", () => {
      const { context } = loadCoreContext();
      const fleet = context.GeminiFleet;
      const customLadder = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"];

      fleet.markModelDailyExhausted("gemini-2.5-flash");
      expect(fleet.getDynamicModelLadder("test-key", customLadder)).toEqual([
        "gemini-2.5-flash-lite",
        "gemini-2.5-pro",
      ]);

      // Ban remaining models -> falls back to first candidate as last resort
      fleet.markModelDailyExhausted("gemini-2.5-flash-lite");
      fleet.markModelDailyExhausted("gemini-2.5-pro");
      expect(fleet.getDynamicModelLadder("test-key", customLadder)).toEqual(["gemini-2.5-flash"]);
    });

    test("callGeminiAPI retries transient 429/503 on same model without banning and handles plain-text fallback", () => {
      let attempt = 0;
      let sleptMs = 0;
      const { context } = loadCoreContext({
        Utilities: createUtilitiesMock({
          sleep: (ms: number) => {
            sleptMs += ms;
          },
        }),
        UrlFetchApp: createUrlFetchAppMock(() => {
          attempt++;
          if (attempt === 1) {
            return createHttpResponse(503, "Service temporarily overloaded");
          }
          return createGeminiCandidateResponse("Plain unstructured summary text");
        }),
      });

      const res = context.GeminiFleet.callGeminiAPI(
        { contents: [] },
        "test-key",
        ["gemini-2.5-flash", "gemini-2.5-pro"],
        { retryDelayMs: 250 }
      );

      expect(attempt).toBe(2);
      expect(sleptMs).toBe(250);
      expect(res).toEqual({ text: "Plain unstructured summary text", _modelUsed: "gemini-2.5-flash" });
      expect(context.GeminiFleet.isModelDailyExhausted("gemini-2.5-flash")).toBe(false);
    });

    test("discoverAvailableModels serves cached list without network fetch and falls back when apiKey is empty", () => {
      let fetchCalls = 0;
      const { context, scriptCacheStore } = loadCoreContext({
        UrlFetchApp: createUrlFetchAppMock(() => {
          fetchCalls++;
          return createHttpResponse(500, "Server Error");
        }),
      });

      // Cache hit skips UrlFetchApp completely
      scriptCacheStore["DISCOVERED_GEMINI_MODELS"] = JSON.stringify(["gemini-2.5-flash", "gemini-2.5-pro"]);
      const cached = context.GeminiFleet.discoverAvailableModels("test-key");
      expect(cached).toEqual(["gemini-2.5-flash", "gemini-2.5-pro"]);
      expect(fetchCalls).toBe(0);

      // Missing apiKey falls back to DEFAULT_MODEL_LADDER
      const fallback = context.GeminiFleet.discoverAvailableModels("", { bypassCache: true });
      expect(fallback).toEqual(context.GeminiFleet.DEFAULT_MODEL_LADDER);
    });

    test("DriveMetadata.updateFileMetadata prefers Drive.Files.patch and falls back to DriveApp on error", () => {
      let patchedPayload: any = null;
      let fallbackDesc = "";

      const { context: patchCtx } = loadCoreContext({
        Drive: {
          Files: {
            patch: (resource: any, fileId: string) => {
              patchedPayload = { resource, fileId };
            },
          },
        },
        DriveApp: {
          getFileById: () => ({
            getId: () => "file_patch_1",
            getDescription: () => "",
            setDescription: (d: string) => {
              fallbackDesc = d;
            },
          }),
        },
      });

      const out1 = patchCtx.DriveMetadata.updateFileMetadata("file_patch_1", { doc_type: "Contract" });
      expect(patchedPayload.fileId).toBe("file_patch_1");
      expect(patchedPayload.resource.description).toBe(out1);
      expect(fallbackDesc).toBe("");

      // Now simulate Drive.Files.patch throwing -> must fall back to DriveApp.setDescription
      const { context: fbCtx } = loadCoreContext({
        Drive: {
          Files: {
            patch: () => {
              throw new Error("Drive v2 API disabled");
            },
          },
        },
        DriveApp: {
          getFileById: () => ({
            getId: () => "file_fb_1",
            getDescription: () => "",
            setDescription: (d: string) => {
              fallbackDesc = d;
            },
          }),
        },
      });

      const out2 = fbCtx.DriveMetadata.updateFileMetadata("file_fb_1", { doc_type: "Memo" });
      expect(fallbackDesc).toBe(out2);
      expect(fallbackDesc).toContain('"doc_type":"Memo"');
    });

    test("DriveMetadata.updateFileMetadata supports Drive API v3 update and falls back to DriveApp on error", () => {
      let updatedPayload: any = null;
      let fallbackDesc = "";

      const { context: updateCtx } = loadCoreContext({
        Drive: {
          Files: {
            update: (resource: any, fileId: string) => {
              updatedPayload = { resource, fileId };
            },
          },
        },
        DriveApp: {
          getFileById: () => ({
            getId: () => "file_update_1",
            getDescription: () => "",
            setDescription: (d: string) => {
              fallbackDesc = d;
            },
          }),
        },
      });

      const out1 = updateCtx.DriveMetadata.updateFileMetadata("file_update_1", { doc_type: "Spec" });
      expect(updatedPayload.fileId).toBe("file_update_1");
      expect(updatedPayload.resource.description).toBe(out1);
      expect(fallbackDesc).toBe("");

      // Simulate Drive.Files.update throwing -> must fall back to DriveApp.setDescription
      const { context: fbCtx } = loadCoreContext({
        Drive: {
          Files: {
            update: () => {
              throw new Error("Drive v3 API unavailable");
            },
          },
        },
        DriveApp: {
          getFileById: () => ({
            getId: () => "file_update_fb_1",
            getDescription: () => "",
            setDescription: (d: string) => {
              fallbackDesc = d;
            },
          }),
        },
      });

      const out2 = fbCtx.DriveMetadata.updateFileMetadata("file_update_fb_1", { doc_type: "Notes" });
      expect(fallbackDesc).toBe(out2);
      expect(fallbackDesc).toContain('"doc_type":"Notes"');
    });

    test("DriveMetadata.updateFileMetadata logs a warning when reading existing description fails and still writes metadata", () => {
      const logs: string[] = [];
      let savedDesc = "";

      const { context: warnCtx } = loadCoreContext({
        Logger: {
          log: (msg: string) => {
            logs.push(msg);
          },
        },
        DriveApp: {
          getFileById: () => ({
            getId: () => "file_warn_1",
            getDescription: () => {
              throw new Error("Permission denied");
            },
            setDescription: (d: string) => {
              savedDesc = d;
            },
          }),
        },
      });

      const out = warnCtx.DriveMetadata.updateFileMetadata("file_warn_1", { doc_type: "Report" });
      expect(logs.some((m) => m.includes("[WARN]") && m.includes("file_warn_1"))).toBe(true);
      expect(savedDesc).toBe(out);
      expect(savedDesc).toContain('"doc_type":"Report"');
    });

    test("SheetKit.getIndexedFileIds aggregates unique 25+ char file IDs across multiple tabs", () => {
      const sheets: Record<string, any> = {
        "Master Index": {
          getLastRow: () => 3,
          getRange: () => ({
            getValues: () => [
              ["https://docs.google.com/document/d/1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8/edit"],
              [""],
            ],
          }),
        },
        "Review_Queue": {
          getLastRow: () => 3,
          getRange: () => ({
            getValues: () => [
              ["1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA"],
              ["1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8"], // duplicate across tabs
            ],
          }),
        },
      };

      const mockSs = {
        getSheetByName: (name: string) => sheets[name] || null,
      };

      const { context } = loadCoreContext();
      const ids = context.SheetKit.getIndexedFileIds(mockSs, [
        { name: "Master Index", col: 2 },
        { name: "Review_Queue", col: 1 },
        { name: "NonExistentTab", col: 1 },
      ]);

      expect(Array.from(ids)).toEqual([
        "1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8",
        "1XE78-Gae0a5DfkuC0lJcy62XjreqPIPovy8LuoAT3gA",
      ]);
    });

    test("Harness.createTaskAlert honors dueIsoString and falls back to email when Tasks service is unavailable", () => {
      let insertedTask: any = null;
      const { context: taskCtx } = loadCoreContext({
        Tasks: {
          newTask: () => ({}),
          Tasks: {
            insert: (t: any, listId: string) => {
              insertedTask = { t, listId };
              return t;
            },
          },
        },
      });

      taskCtx.Harness.createTaskAlert("Quota Check", "Verify key", {
        dueIsoString: "2026-12-20T00:00:00.000Z",
        taskListId: "custom_list",
      });
      expect(insertedTask.t.due).toBe("2026-12-20T00:00:00.000Z");
      expect(insertedTask.listId).toBe("custom_list");

      // Without Tasks global, must fall back to GmailApp.sendEmail
      let fallbackMail: any = null;
      const { context: fbCtx } = loadCoreContext({
        GmailApp: {
          sendEmail: (to: string, subj: string, body: string) => {
            fallbackMail = { to, subj, body };
          },
        },
      });

      const res = fbCtx.Harness.createTaskAlert("Quota Alert", "All models down", {
        fallbackEmail: "ops@example.com",
      });
      expect(res).toBeNull();
      expect(fallbackMail).toEqual({
        to: "ops@example.com",
        subj: "[ALERT] Quota Alert",
        body: "All models down",
      });
    });

    test("SparkCore facade methods delegate end-to-end to underlying subsystems", () => {
      const { context } = loadCoreContext();
      const sc = context.SparkCore;

      expect(sc.extractFileId("https://drive.google.com/file/d/1a3FMHki_nWCJarJPmrovlxvMfEEI89KL/view")).toBe(
        "1a3FMHki_nWCJarJPmrovlxvMfEEI89KL"
      );
      expect(sc.sanitizeCellValue("=IMPORTXML()")).toBe("'=IMPORTXML()");
      expect(sc.parseMetadata('{"schema_v":1,"doc_type":"Brief"}')).toEqual({ schema_v: 1, doc_type: "Brief" });
      expect(sc.isDailyQuotaError(429, "requests per day exceeded")).toBe(true);
      const budget = sc.createExecutionBudget(5000);
      expect(budget.maxRunTimeMs).toBe(5000);
      expect(budget.isTimeExpiring()).toBe(false);
    });
  });

  // -------------------------------------------------------------
  // 9. TDD — SparkCore Updates (GAS Exports, Merge-Safe Metadata, 3.x Fleet, Tasks)
  // -------------------------------------------------------------
  describe("9. TDD — SparkCore Updates", () => {
    test("GAS Library Top-Level Exports: top-level wrapper functions and DEFAULT_MODEL_LADDER exist on global scope", () => {
      const { context } = loadCoreContext();

      // In Google Apps Script, library consumers access top-level functions and vars directly
      // (e.g. SparkCore.callGeminiAPI calls the library's top-level function callGeminiAPI).
      expect(typeof context.callGeminiAPI).toBe("function");
      expect(typeof context.discoverAvailableModels).toBe("function");
      expect(typeof context.getDynamicModelLadder).toBe("function");
      expect(typeof context.isDailyQuotaError).toBe("function");
      expect(typeof context.isModelDailyExhausted).toBe("function");
      expect(typeof context.markModelDailyExhausted).toBe("function");
      expect(typeof context.clearModelBans).toBe("function");
      expect(typeof context.getSecondsUntilPacificMidnight).toBe("function");
      expect(typeof context.getSecondsUntilUtcMidnight).toBe("function");
      expect(typeof context.parseMetadata).toBe("function");
      expect(typeof context.formatMetadata).toBe("function");
      expect(typeof context.isAlreadyClassified).toBe("function");
      expect(typeof context.updateFileMetadata).toBe("function");
      expect(typeof context.tagAsAiGenerated).toBe("function");
      expect(typeof context.isAiTaggedInDescription).toBe("function");
      expect(typeof context.createDocInFolder).toBe("function");
      expect(typeof context.extractFileId).toBe("function");
      expect(typeof context.crawlFolderTree).toBe("function");
      expect(typeof context.extractFileTextSnippet).toBe("function");
      expect(typeof context.getPrimaryParentId).toBe("function");
      expect(typeof context.isFolderExcluded).toBe("function");
      expect(typeof context.isTitleExcluded).toBe("function");
      expect(typeof context.sanitizeCellValue).toBe("function");
      expect(typeof context.getQueuedFileIds).toBe("function");
      expect(typeof context.getIndexedFileIds).toBe("function");
      expect(typeof context.normalizeYearOrDateCell).toBe("function");
      expect(typeof context.normalizeYear).toBe("function");
      expect(typeof context.normalizeDate).toBe("function");
      expect(typeof context.applyApprovedTaxonomyMerges).toBe("function");
      expect(typeof context.batchAppendRows).toBe("function");
      expect(typeof context.deduplicateRowsByColumn).toBe("function");
      expect(typeof context.normalizeDateColumn).toBe("function");
      expect(typeof context.backfillEmptyCells).toBe("function");
      expect(typeof context.createExecutionBudget).toBe("function");
      expect(typeof context.dispatchError).toBe("function");
      expect(typeof context.safeExecute).toBe("function");
      expect(typeof context.clearTriggers).toBe("function");
      expect(typeof context.installDailyTrigger).toBe("function");
      expect(typeof context.installIntervalTrigger).toBe("function");
      expect(typeof context.installWeeklyTrigger).toBe("function");
      expect(typeof context.createTaskAlert).toBe("function");
      expect(typeof context.sendEmailDigest).toBe("function");
      expect(Array.isArray(context.DEFAULT_MODEL_LADDER)).toBe(true);
      expect(Object.isFrozen(context.DEFAULT_MODEL_LADDER)).toBe(true);

      // End-to-end call through top-level functions
      expect(context.extractFileId("https://drive.google.com/file/d/1a3FMHki_nWCJarJPmrovlxvMfEEI89KL/view")).toBe(
        "1a3FMHki_nWCJarJPmrovlxvMfEEI89KL"
      );
      expect(context.sanitizeCellValue("=1+1")).toBe("'=1+1");
    });

    test("DriveMetadata.updateFileMetadata merges existing Schema v1 metadata and extraTags without wiping prior fields", () => {
      let currentDesc = JSON.stringify({
        schema_v: 1,
        doc_type: "Strategic Memo",
        author_type: "human",
        tags: ["Leadership", "2026"],
      });

      const mockFile = {
        getId: () => "merge_file_1",
        getDescription: () => currentDesc,
        setDescription: (d: string) => {
          currentDesc = d;
        },
      };

      const { context } = loadCoreContext({
        DriveApp: {
          getFileById: () => mockFile,
        },
      });

      const updated = context.DriveMetadata.updateFileMetadata(
        mockFile,
        { reviewed: true, tags: ["Writing-Sample", "Leadership"] },
        ["Executive", "2026"]
      );

      const parsed = JSON.parse(updated);
      expect(parsed.schema_v).toBe(1);
      expect(parsed.doc_type).toBe("Strategic Memo"); // preserved!
      expect(parsed.author_type).toBe("human"); // preserved!
      expect(parsed.reviewed).toBe(true); // added!
      expect(parsed.tags).toEqual(["Leadership", "2026", "Writing-Sample", "Executive"]); // merged & deduplicated!
    });

    test("DriveMetadata.tagAsAiGenerated and isAiTaggedInDescription stamp and detect AI-generated files while preserving existing metadata", () => {
      let currentDesc = JSON.stringify({
        schema_v: 1,
        doc_type: "Research Report",
        tags: ["Architecture"],
      });

      const mockFile = {
        getId: () => "ai_file_1",
        getDescription: () => currentDesc,
        setDescription: (d: string) => {
          currentDesc = d;
        },
      };

      const { context } = loadCoreContext({
        DriveApp: {
          getFileById: () => mockFile,
        },
      });

      expect(context.DriveMetadata.isAiTaggedInDescription(mockFile)).toBe(false);

      const stamped = context.DriveMetadata.tagAsAiGenerated(mockFile, "gemini_deep_research", ["Automated"]);
      const parsed = JSON.parse(stamped);
      expect(parsed.schema_v).toBe(1);
      expect(parsed.doc_type).toBe("Research Report");
      expect(parsed.author_type).toBe("ai_generated");
      expect(parsed.generator).toBe("gemini_deep_research");
      expect(parsed.tags).toContain("Architecture");
      expect(parsed.tags).toContain("AI-Generated");
      expect(parsed.tags).toContain("Automated");
      expect(parsed.tagged_at).toBeDefined();

      expect(context.DriveMetadata.isAiTaggedInDescription(mockFile)).toBe(true);
      expect(context.DriveMetadata.isAiTaggedInDescription('{"ai_generated": true}')).toBe(true);
      expect(context.DriveMetadata.isAiTaggedInDescription('{"tags": ["AI-Generated"]}')).toBe(true);
      expect(context.DriveMetadata.isAiTaggedInDescription("Plain human text")).toBe(false);
    });

    test("GeminiFleet 3.x-first ladder excludes deprecated gemini-2.0-* models and excludes gemma in discovery", () => {
      const { context } = loadCoreContext();
      const ladder: string[] = context.GeminiFleet.DEFAULT_MODEL_LADDER;

      expect(ladder[0]).toBe("gemini-3.8-flash");
      expect(ladder.some((m) => m.startsWith("gemini-2.0"))).toBe(false);
      expect(context.GeminiFleet.EXCLUDED_KEYWORDS).toContain("gemma");

      // Pacific midnight helper returns valid seconds range
      const sec = context.GeminiFleet.getSecondsUntilPacificMidnight();
      expect(sec).toBeGreaterThanOrEqual(60);
      expect(sec).toBeLessThanOrEqual(86400);
      expect(Math.abs(context.GeminiFleet.getSecondsUntilUtcMidnight() - sec)).toBeLessThanOrEqual(2);
    });

    test("GeminiFleet.discoverAvailableModels paginates with pageSize=100 & nextPageToken and excludes gemma", () => {
      const fetchedUrls: string[] = [];
      const { context } = loadCoreContext({
        UrlFetchApp: createUrlFetchAppMock((url) => {
          fetchedUrls.push(url);
          if (!url.includes("pageToken=")) {
            return createHttpResponse(200, {
              models: [
                { name: "models/gemma-3-27b-it", supportedGenerationMethods: ["generateContent"] },
                { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
              ],
              nextPageToken: "page_2_token",
            });
          }
          return createHttpResponse(200, {
            models: [
              { name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] },
            ],
          });
        }),
      });

      const discovered = context.GeminiFleet.discoverAvailableModels("test_key", { bypassCache: true });
      expect(fetchedUrls.length).toBe(2);
      expect(fetchedUrls[0]).toContain("pageSize=100");
      expect(fetchedUrls[1]).toContain("pageToken=page_2_token");
      expect(discovered).toEqual(["gemini-3.8-flash", "gemini-2.5-pro"]);
    });

    test("GeminiFleet.getDynamicModelLadder invokes live discovery even when passed a copied DEFAULT_MODEL_LADDER", () => {
      let discoveryCalled = false;
      const { context } = loadCoreContext({
        UrlFetchApp: createUrlFetchAppMock((url) => {
          if (url.includes("/v1beta/models")) {
            discoveryCalled = true;
            return createHttpResponse(200, {
              models: [
                { name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] },
                { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
              ],
            });
          }
          return createHttpResponse(404, "Not Found");
        }),
      });

      // Consumers pass SparkCore.DEFAULT_MODEL_LADDER (a .slice() copy) -> must NOT bypass live discovery!
      const copiedDefaultLadder = context.SparkCore.DEFAULT_MODEL_LADDER;
      const active = context.GeminiFleet.getDynamicModelLadder("live_api_key", copiedDefaultLadder);

      expect(discoveryCalled).toBe(true);
      expect(active).toEqual(["gemini-3.8-flash", "gemini-3.5-flash-lite"]);
    });

    test("GeminiFleet.callGeminiAPI throws descriptive Error when options.throwOnFailure is true", () => {
      const { context } = loadCoreContext({
        UrlFetchApp: createUrlFetchAppMock(() => createHttpResponse(403, "API key invalid or restricted")),
      });

      expect(() =>
        context.GeminiFleet.callGeminiAPI(
          { contents: [] },
          "bad_key",
          ["gemini-3.8-flash"],
          { throwOnFailure: true }
        )
      ).toThrow(/HTTP 403/);
    });

    test("core/src/appsscript.json enables Tasks v1 Advanced Service and tasks OAuth scope", async () => {
      const manifest = JSON.parse(
        await Bun.file(path.join(coreDir, "appsscript.json")).text()
      );
      const services = manifest.dependencies?.enabledAdvancedServices || [];
      const tasksService = services.find((s: any) => s.userSymbol === "Tasks" && s.serviceId === "tasks");
      expect(tasksService).toBeDefined();
      expect(tasksService.version).toBe("v1");
      expect(manifest.oauthScopes).toContain("https://www.googleapis.com/auth/tasks");
    });

    test("SheetKit.appendRowsWithRetry retries transient Sheets errors, spools on failure, and flushes without duplicates on next run", () => {
      const sheetRows: any[][] = [["Header1", "Header2"]];
      let failWrites = true;
      let writeAttempts = 0;
      const sleepDurations: number[] = [];

      const mockSheet = {
        getLastRow: () => sheetRows.length,
        getMaxRows: () => 100,
        getMaxColumns: () => 10,
        getRange: (startRow: number, _startCol: number, numRows: number, numCols: number) => ({
          getValues: () =>
            sheetRows
              .slice(startRow - 1, startRow - 1 + numRows)
              .map((r) => r.slice(0, numCols)),
          setValues: (vals: any[][]) => {
            writeAttempts++;
            if (failWrites) {
              throw new Error("Service Spreadsheets failed while accessing document (transient 503)");
            }
            for (const row of vals) {
              sheetRows.push(row);
            }
          },
        }),
      };

      const { context, scriptPropsStore } = loadCoreContext({
        Utilities: {
          formatDate: (d: Date) => d.toISOString().slice(0, 10),
          sleep: (ms: number) => {
            sleepDurations.push(ms);
          },
          base64Encode: (b: number[]) => Buffer.from(b).toString("base64"),
        },
        SpreadsheetApp: {
          openById: (_id: string) => ({
            getId: () => "ss_retry_test",
            getSheetByName: (name: string) => (name === "Logs" ? mockSheet : null),
          }),
        },
      });

      // Top-level GAS export exists
      expect(typeof context.appendRowsWithRetry).toBe("function");

      // Run 1: All 3 retries fail -> rows are spooled to PropertiesService
      const run1 = context.appendRowsWithRetry(
        "ss_retry_test",
        "Logs",
        [
          ["2026-12-15", "Row A"],
          ["2026-12-15", "Row B"],
        ],
        { maxRetries: 3, backoffMs: 100 }
      );
      expect(run1.ok).toBe(false);
      expect(run1.written).toBe(0);
      expect(run1.spooled).toBe(2);
      expect(run1.attempts).toBe(3);
      expect(writeAttempts).toBe(3);
      expect(sleepDurations).toEqual([100, 200]);
      expect(scriptPropsStore["SPARK_SPOOL_ss_retry_test_Logs"]).toBeDefined();

      // Simulate Row A having already landed in the sheet before Run 2 (ambiguous timeout scenario)
      sheetRows.push(["2026-12-15", "Row A"]);

      // Run 2: Sheets recovers -> flushes spooled Row B + new Row C, skipping already-present Row A
      failWrites = false;
      const run2 = context.appendRowsWithRetry(
        "ss_retry_test",
        "Logs",
        [
          ["2026-12-15", "Row B"], // duplicate of spooled row
          ["2026-12-15", "Row C"],
        ],
        { maxRetries: 3, backoffMs: 100 }
      );
      expect(run2.ok).toBe(true);
      expect(run2.flushedFromSpool).toBe(2);
      expect(run2.written).toBe(2); // Row B + Row C (Row A skipped because already in sheet)
      expect(run2.spooled).toBe(0);
      expect(scriptPropsStore["SPARK_SPOOL_ss_retry_test_Logs"]).toBeUndefined();
      expect(sheetRows).toEqual([
        ["Header1", "Header2"],
        ["2026-12-15", "Row A"],
        ["2026-12-15", "Row B"],
        ["2026-12-15", "Row C"],
      ]);
    });

    test("SheetKit.appendRowsWithRetry resumes after the last written chunk on retry and spools only unwritten rows", () => {
      const sheetRows: any[][] = [["H1", "H2"]];
      let setValuesCalls = 0;
      let failOnCall: (n: number) => boolean = () => false;

      const mockSheet = {
        getLastRow: () => sheetRows.length,
        getMaxRows: () => 1000,
        getMaxColumns: () => 10,
        getRange: () => ({
          getValues: () => [],
          setValues: (vals: any[][]) => {
            setValuesCalls++;
            if (failOnCall(setValuesCalls)) throw new Error("transient 503");
            for (const row of vals) sheetRows.push(row);
          },
        }),
      };

      const { context, scriptPropsStore } = loadCoreContext({
        SpreadsheetApp: {
          openById: () => ({ getId: () => "ss_chunks", getSheetByName: () => mockSheet }),
        },
      });

      const rows = [["a", 1], ["b", 2], ["c", 3], ["d", 4], ["e", 5]];

      // Chunk 2 (call #2) fails once; the retry must not re-append chunk 1.
      failOnCall = (n) => n === 2;
      const res = context.appendRowsWithRetry("ss_chunks", "Logs", rows, { chunkSize: 2, maxRetries: 3, backoffMs: 0 });
      expect(res.ok).toBe(true);
      expect(res.written).toBe(5);
      expect(res.attempts).toBe(2);
      expect(sheetRows.slice(1)).toEqual(rows);

      // Every attempt fails after chunk 1: only the unwritten rows are spooled.
      sheetRows.length = 1;
      setValuesCalls = 0;
      failOnCall = (n) => n >= 2;
      const failed = context.appendRowsWithRetry("ss_chunks", "Logs", rows, { chunkSize: 2, maxRetries: 2, backoffMs: 0 });
      expect(failed.ok).toBe(false);
      expect(failed.written).toBe(2);
      expect(failed.spooled).toBe(3);
      expect(sheetRows.slice(1)).toEqual([["a", 1], ["b", 2]]);
      expect(JSON.parse(scriptPropsStore["SPARK_SPOOL_ss_chunks_Logs"]!)).toEqual([["c", 3], ["d", 4], ["e", 5]]);
    });

    test("SheetKit.appendRowsWithRetry spool dedupe matches rows read back as Dates and without the sanitizing apostrophe", () => {
      const ts = "2026-12-15T14:03:22.123Z";
      // What getValues() returns for rows that already landed: a Date for the timestamp and the
      // formula-looking text without the leading apostrophe that sanitizeCellValue added.
      const sheetValues: any[][] = [
        ["Run Timestamp", "Summary"],
        [new Date(ts), "=SUM(1,2) payload"],
      ];
      const appended: any[][] = [];

      const mockSheet = {
        getLastRow: () => sheetValues.length,
        getMaxRows: () => 100,
        getMaxColumns: () => 10,
        getRange: (startRow: number, _c: number, numRows: number, numCols: number) => ({
          getValues: () => sheetValues.slice(startRow - 1, startRow - 1 + numRows).map((r) => r.slice(0, numCols)),
          setValues: (vals: any[][]) => {
            for (const row of vals) {
              appended.push(row);
              sheetValues.push(row);
            }
          },
        }),
      };

      const { context, scriptPropsStore } = loadCoreContext({
        SpreadsheetApp: {
          openById: () => ({ getId: () => "ss_dedupe", getSheetByName: () => mockSheet }),
        },
      });

      scriptPropsStore["SPARK_SPOOL_ss_dedupe_Logs"] = JSON.stringify([
        [ts, "=SUM(1,2) payload"], // already in the sheet
        ["2026-12-15T15:00:00.000Z", "new row"],
      ]);

      const res = context.appendRowsWithRetry("ss_dedupe", "Logs", [], { maxRetries: 1, backoffMs: 0 });
      expect(res.ok).toBe(true);
      expect(res.flushedFromSpool).toBe(2);
      expect(res.written).toBe(1);
      expect(appended).toEqual([["2026-12-15T15:00:00.000Z", "new row"]]);
    });

    test("Harness.upsertAlertTask inserts once and updates existing uncompleted task in place on repeat alertKey", () => {
      const openTasks: Array<{ id: string; title: string; notes: string; status: string; due?: string }> = [];
      let insertCount = 0;
      let patchCount = 0;

      const { context } = loadCoreContext({
        Tasks: {
          newTask: () => ({}),
          Tasks: {
            list: () => ({ items: openTasks }),
            insert: (task: any) => {
              insertCount++;
              const created = {
                id: "task_" + insertCount,
                title: task.title,
                notes: task.notes,
                due: task.due,
                status: "needsAction",
              };
              openTasks.push(created);
              return created;
            },
            patch: (patchPayload: any, _listId: string, taskId: string) => {
              patchCount++;
              const target = openTasks.find((t) => t.id === taskId);
              if (target) {
                Object.assign(target, patchPayload);
              }
              return target;
            },
          },
        },
      });

      // Top-level GAS export exists
      expect(typeof context.upsertAlertTask).toBe("function");

      // First call inserts a new task with [Spark-Alert: QUOTA_EXHAUSTED]
      const first = context.upsertAlertTask("QUOTA_EXHAUSTED", "URGENT: Quota Hit", "First failure details");
      expect(first).toBeDefined();
      expect(insertCount).toBe(1);
      expect(patchCount).toBe(0);
      expect(openTasks.length).toBe(1);
      expect(openTasks[0]!.notes).toContain("[Spark-Alert: QUOTA_EXHAUSTED]");
      expect(openTasks[0]!.notes).toContain("First failure details");

      // Second call with same alertKey updates existing task rather than inserting a duplicate
      const second = context.upsertAlertTask("QUOTA_EXHAUSTED", "URGENT: Quota Hit Again", "Second failure details");
      expect(second).toBeDefined();
      expect(insertCount).toBe(1);
      expect(patchCount).toBe(1);
      expect(openTasks.length).toBe(1);
      expect(openTasks[0]!.title).toBe("URGENT: Quota Hit Again");
      expect(openTasks[0]!.notes).toContain("[Spark-Alert: QUOTA_EXHAUSTED]");
      expect(openTasks[0]!.notes).toContain("Second failure details");
      expect(openTasks[0]!.notes).toContain("Last updated:");

      // Different alertKey creates a separate task
      context.upsertAlertTask("DRIVE_ERROR", "URGENT: Drive Error", "Drive timeout");
      expect(insertCount).toBe(2);
      expect(openTasks.length).toBe(2);
    });

    test("Harness.upsertAlertTask paginates Tasks.Tasks.list with maxResults=100 and nextPageToken", () => {
      const listCalls: any[] = [];
      let patchedTaskId = "";
      let inserted = 0;

      const { context } = loadCoreContext({
        Tasks: {
          newTask: () => ({}),
          Tasks: {
            list: (_listId: string, params: any) => {
              listCalls.push(params);
              if (!params.pageToken) {
                return {
                  items: [{ id: "t_page1", title: "Other task", notes: "unrelated", status: "needsAction" }],
                  nextPageToken: "tok_page_2",
                };
              }
              return {
                items: [
                  {
                    id: "t_page2_match",
                    title: "Old Quota Alert",
                    notes: "[Spark-Alert: QUOTA_EXHAUSTED]\nOld details",
                    status: "needsAction",
                  },
                ],
              };
            },
            patch: (payload: any, _listId: string, taskId: string) => {
              patchedTaskId = taskId;
              return { id: taskId, ...payload };
            },
            insert: () => {
              inserted++;
              return {};
            },
          },
        },
      });

      const res = context.upsertAlertTask("QUOTA_EXHAUSTED", "Updated Quota Alert", "New details");
      expect(listCalls.length).toBe(2);
      expect(listCalls[0]).toEqual({ showCompleted: false, maxResults: 100 });
      expect(listCalls[1]).toEqual({ showCompleted: false, maxResults: 100, pageToken: "tok_page_2" });
      expect(patchedTaskId).toBe("t_page2_match");
      expect(inserted).toBe(0);
      expect(res.title).toBe("Updated Quota Alert");
    });

    test("SheetKit.appendRowsWithRetry reports spooled=0 when setProperty throws and skips narrow-sheet tail read", () => {
      // Case 1: PropertiesService.setProperty throws -> spooled must be 0
      const { context: errCtx } = loadCoreContext({
        PropertiesService: createPropertiesServiceMock({}, {
          setProperty: () => {
            throw new Error("Property value exceeds 9KB limit");
          },
        }),
        SpreadsheetApp: {
          openById: () => {
            throw new Error("Transient Sheets outage");
          },
        },
      });

      const failedRes = errCtx.appendRowsWithRetry("ss_err", "Logs", [["big_row"]], { maxRetries: 1, backoffMs: 0 });
      expect(failedRes.ok).toBe(false);
      expect(failedRes.spooled).toBe(0);

      // Case 2: Narrow sheet (maxColumns < numCols) during spool flush skips tail read without throwing
      let tailReadCalled = false;
      let expandedCols = 0;
      let appendedVals: any[][] = [];

      const { context: narrowCtx, scriptPropsStore } = loadCoreContext({
        SpreadsheetApp: {
          openById: () => ({
            getId: () => "ss_narrow",
            getSheetByName: () => ({
              getLastRow: () => 1,
              getMaxRows: () => 50,
              getMaxColumns: () => 2,
              insertColumnsAfter: (_after: number, count: number) => {
                expandedCols = count;
              },
              getRange: (_startRow: number, _startCol: number, _numRows: number, numCols: number) => ({
                getValues: () => {
                  tailReadCalled = true;
                  if (numCols > 2) throw new Error("Columns out of bounds");
                  return [];
                },
                setValues: (vals: any[][]) => {
                  appendedVals = vals;
                },
              }),
            }),
          }),
        },
      });

      scriptPropsStore["SPARK_SPOOL_ss_narrow_Logs"] = JSON.stringify([["c1", "c2", "c3", "c4"]]);
      const flushRes = narrowCtx.appendRowsWithRetry("ss_narrow", "Logs", [], { maxRetries: 1, backoffMs: 0 });
      expect(flushRes.ok).toBe(true);
      expect(flushRes.written).toBe(1);
      expect(tailReadCalled).toBe(false);
      expect(expandedCols).toBe(2);
      expect(appendedVals).toEqual([["c1", "c2", "c3", "c4"]]);
    });
  });

  // -------------------------------------------------------------
  // 10. Chunked PropertiesService State Persistence
  // -------------------------------------------------------------
  describe("10. Chunked PropertiesService State Persistence", () => {
    test("round-trips payloads larger than 9KB across multiple UTF-8 byte-bounded chunks and clears cleanly", () => {
      const { context, scriptPropsStore } = loadCoreContext();
      const largePayload = {
        cursor: "page_42",
        processedIds: Array.from({ length: 300 }, (_, i) => `file_${String(i).padStart(4, "0")}_${"x".repeat(40)}`),
        unicodeNote: "Résumé 🚀 日本語 — ".repeat(120),
      };

      const writeRes = context.SparkCore.writeChunkedState("KG_INGEST_STATE", largePayload);
      expect(writeRes.ok).toBe(true);
      expect(writeRes.key).toBe("KG_INGEST_STATE");
      expect(writeRes.chunks).toBeGreaterThan(2);
      expect(writeRes.bytes).toBeGreaterThan(9216);

      // Every stored property value must stay safely under Google's 9KB (9,216 byte) per-property limit
      for (const [k, v] of Object.entries(scriptPropsStore)) {
        if (k === "KG_INGEST_STATE" || k.startsWith("KG_INGEST_STATE__chunk_")) {
          expect(Buffer.byteLength(v, "utf8")).toBeLessThanOrEqual(8000);
        }
      }

      const restored = context.SparkCore.readChunkedState("KG_INGEST_STATE");
      expect(restored).toEqual(largePayload);

      // Top-level GAS library exports work identically
      expect(context.readChunkedState("KG_INGEST_STATE")).toEqual(largePayload);

      const clearRes = context.SparkCore.clearChunkedState("KG_INGEST_STATE");
      expect(clearRes.ok).toBe(true);
      expect(clearRes.deletedKeys).toBe(writeRes.chunks + 1);
      expect(Object.keys(scriptPropsStore).filter((k) => k.startsWith("KG_INGEST_STATE"))).toEqual([]);
      expect(context.SparkCore.readChunkedState("KG_INGEST_STATE")).toBeNull();
    });

    test("overwriting with a shrinking payload deletes stale trailing chunks and reads back cleanly", () => {
      const { context, scriptPropsStore } = loadCoreContext();
      const bigState = { step: 1, items: Array.from({ length: 80 }, (_, i) => `item_${i}_${"a".repeat(30)}`) };

      const firstWrite = context.SparkCore.writeChunkedState("GTD_STATE", bigState, { chunkSizeBytes: 512 });
      expect(firstWrite.chunks).toBeGreaterThanOrEqual(5);
      expect(firstWrite.clearedStaleChunks).toBe(0);

      // Shrink down to a 1-chunk payload
      const smallState = { step: 2, items: ["done"] };
      const secondWrite = context.SparkCore.writeChunkedState("GTD_STATE", smallState, { chunkSizeBytes: 512 });
      expect(secondWrite.chunks).toBe(1);
      expect(secondWrite.gen).toBe(2);
      expect(secondWrite.clearedStaleChunks).toBe(firstWrite.chunks);

      const remainingKeys = Object.keys(scriptPropsStore)
        .filter((k) => k.startsWith("GTD_STATE"))
        .sort();
      expect(remainingKeys).toEqual(["GTD_STATE", "GTD_STATE__chunk_g2_0"]);
      expect(context.SparkCore.readChunkedState("GTD_STATE")).toEqual(smallState);

      // Even if manifest was corrupted while orphaned chunks existed, a new write cleans them up
      scriptPropsStore["GTD_STATE"] = "{corrupt";
      scriptPropsStore["GTD_STATE__chunk_4"] = "stale_orphan";
      const recoveryWrite = context.SparkCore.writeChunkedState("GTD_STATE", { recovered: true }, { chunkSizeBytes: 512 });
      expect(recoveryWrite.clearedStaleChunks).toBe(2);
      expect(scriptPropsStore["GTD_STATE__chunk_4"]).toBeUndefined();
      expect(context.SparkCore.readChunkedState("GTD_STATE")).toEqual({ recovered: true });
    });

    test("handles missing chunks, corrupt manifests, and tampered chunks without throwing", () => {
      const { context, logs, scriptPropsStore } = loadCoreContext();
      const payload = { cursor: "abc", rows: Array.from({ length: 40 }, (_, i) => `row_${i}_${"z".repeat(25)}`) };
      const writeRes = context.SparkCore.writeChunkedState("RESUME_STATE", payload, { chunkSizeBytes: 256 });
      expect(writeRes.chunks).toBeGreaterThanOrEqual(3);

      // 1. Missing middle chunk
      const savedChunk1 = scriptPropsStore["RESUME_STATE__chunk_g1_1"]!;
      delete scriptPropsStore["RESUME_STATE__chunk_g1_1"];
      expect(context.SparkCore.readChunkedState("RESUME_STATE")).toBeNull();
      expect(context.SparkCore.readChunkedState("RESUME_STATE", { defaultValue: { fallback: true } })).toEqual({
        fallback: true,
      });
      expect(logs.some((l) => l.includes("missing chunk 1"))).toBe(true);

      // 2. Tampered chunk content (same length, still valid JSON if parsed, caught by checksum)
      scriptPropsStore["RESUME_STATE__chunk_g1_1"] = savedChunk1.replace("z", "y");
      expect(context.SparkCore.readChunkedState("RESUME_STATE")).toBeNull();
      expect(logs.some((l) => l.includes("checksum mismatch"))).toBe(true);

      // 3. Corrupt manifest JSON
      scriptPropsStore["RESUME_STATE__chunk_g1_1"] = savedChunk1;
      const savedManifest = scriptPropsStore["RESUME_STATE"]!;
      scriptPropsStore["RESUME_STATE"] = "not-valid-json{{{";
      expect(context.SparkCore.readChunkedState("RESUME_STATE")).toBeNull();
      expect(logs.some((l) => l.includes("corrupt or invalid manifest"))).toBe(true);

      // 4. Invalid manifest version / schema
      scriptPropsStore["RESUME_STATE"] = JSON.stringify({ __spark_chunked_v: 99, chunks: 1, checksum: "deadbeef" });
      expect(context.SparkCore.readChunkedState("RESUME_STATE")).toBeNull();

      // 5. clearChunkedState removes orphaned chunks even when manifest is missing
      delete scriptPropsStore["RESUME_STATE"];
      const clearOrphans = context.SparkCore.clearChunkedState("RESUME_STATE");
      expect(clearOrphans.ok).toBe(true);
      expect(clearOrphans.deletedKeys).toBe(writeRes.chunks);
      expect(Object.keys(scriptPropsStore).filter((k) => k.startsWith("RESUME_STATE"))).toEqual([]);

      // Restore manifest only (all chunks gone) -> returns fallback cleanly
      scriptPropsStore["RESUME_STATE"] = savedManifest;
      expect(context.SparkCore.readChunkedState("RESUME_STATE", { defaultValue: [] })).toEqual([]);
    });

    test("preserves multi-byte UTF-8 and surrogate pairs across chunk boundaries and supports custom properties store", () => {
      const { context, scriptPropsStore } = loadCoreContext();
      const customStore: Record<string, string> = {};
      const customProps = {
        getProperty: (k: string) => customStore[k] ?? null,
        setProperty: (k: string, v: string) => {
          customStore[k] = v;
        },
        deleteProperty: (k: string) => {
          delete customStore[k];
        },
        getProperties: () => ({ ...customStore }),
      };

      // Force tight 10-byte chunk boundaries across 4-byte emoji surrogate pairs
      const emojiPayload = { icons: "🚀🎉🧪🔥✨".repeat(5), text: "café日本語" };
      const res = context.SparkCore.writeChunkedState("EMOJI_STATE", emojiPayload, {
        properties: customProps,
        chunkSizeBytes: 10,
      });

      expect(res.chunks).toBeGreaterThan(5);
      // Isolated from default ScriptProperties
      expect(Object.keys(scriptPropsStore)).toEqual([]);
      for (let i = 0; i < res.chunks; i++) {
        const chunk = customStore[`EMOJI_STATE__chunk_g1_${i}`]!;
        expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(10);
      }

      expect(context.SparkCore.readChunkedState("EMOJI_STATE", { properties: customProps })).toEqual(emojiPayload);
      context.SparkCore.clearChunkedState("EMOJI_STATE", { properties: customProps });
      expect(Object.keys(customStore)).toEqual([]);
    });

    test("validates inputs and handles unavailable PropertiesService safely", () => {
      const { context } = loadCoreContext();
      expect(() => context.SparkCore.writeChunkedState("", { a: 1 })).toThrow(/non-empty string/);
      expect(() => context.SparkCore.writeChunkedState("K", undefined)).toThrow(/JSON-serializable/);
      expect(() => context.SparkCore.writeChunkedState("K", { a: 1 }, { chunkSizeBytes: 2 })).toThrow(/integer >= 4/);
      expect(() => context.SparkCore.clearChunkedState("   ")).toThrow(/non-empty string/);
      expect(context.SparkCore.readChunkedState("")).toBeNull();

      const { context: noPropsCtx } = loadCoreContext({ PropertiesService: undefined });
      expect(() => noPropsCtx.SparkCore.writeChunkedState("K", { a: 1 })).toThrow(/PropertiesService is unavailable/);
      expect(noPropsCtx.SparkCore.readChunkedState("K", { defaultValue: "none" })).toBe("none");
      expect(noPropsCtx.SparkCore.clearChunkedState("K")).toEqual({ ok: false, key: "K", deletedKeys: 0 });
    });

    test("batches PropertiesService RPCs when setProperties/getProperties are available and falls back cleanly for minimal stores", () => {
      const { context } = loadCoreContext();
      const store: Record<string, string> = {};
      const calls: string[] = [];
      const batchedProps = {
        getProperty: (k: string) => {
          calls.push(`getProperty:${k}`);
          return store[k] ?? null;
        },
        getProperties: () => {
          calls.push("getProperties");
          return { ...store };
        },
        setProperty: (k: string, v: string) => {
          calls.push(`setProperty:${k}`);
          store[k] = v;
        },
        setProperties: (props: Record<string, string>, deleteAllOthers?: boolean) => {
          calls.push(`setProperties:${Object.keys(props).length}:deleteAll=${String(deleteAllOthers)}`);
          Object.assign(store, props);
        },
        deleteProperty: (k: string) => {
          calls.push(`deleteProperty:${k}`);
          delete store[k];
        },
      };

      const payload = { rows: Array.from({ length: 30 }, (_, i) => `item_${i}_${"x".repeat(20)}`) };
      const writeRes = context.SparkCore.writeChunkedState("BATCH_STATE", payload, {
        properties: batchedProps,
        chunkSizeBytes: 256,
      });
      expect(writeRes.chunks).toBeGreaterThan(2);
      // Single getProperties() inspect (no redundant getProperty), single setProperties(batch, false) before manifest setProperty
      expect(calls).toEqual([
        "getProperties",
        `setProperties:${writeRes.chunks}:deleteAll=false`,
        "setProperty:BATCH_STATE",
      ]);

      calls.length = 0;
      expect(context.SparkCore.readChunkedState("BATCH_STATE", { properties: batchedProps })).toEqual(payload);
      // Single manifest getProperty + single getProperties() for all chunks
      expect(calls).toEqual(["getProperty:BATCH_STATE", "getProperties"]);

      calls.length = 0;
      const clearRes = context.SparkCore.clearChunkedState("BATCH_STATE", { properties: batchedProps });
      expect(clearRes.deletedKeys).toBe(writeRes.chunks + 1);
      // Single getProperties() inspect (no redundant getProperty) followed by deletes
      expect(calls[0]).toBe("getProperties");
      expect(calls.filter((c) => c.startsWith("getProperty:"))).toEqual([]);

      // Minimal mock without getProperties/setProperties still works end-to-end
      const minStore: Record<string, string> = {};
      const minimalProps = {
        getProperty: (k: string) => minStore[k] ?? null,
        setProperty: (k: string, v: string) => {
          minStore[k] = v;
        },
        deleteProperty: (k: string) => {
          delete minStore[k];
        },
      };
      const minWrite = context.SparkCore.writeChunkedState("MIN_STATE", payload, {
        properties: minimalProps,
        chunkSizeBytes: 256,
      });
      expect(minWrite.chunks).toBeGreaterThan(2);
      expect(context.SparkCore.readChunkedState("MIN_STATE", { properties: minimalProps })).toEqual(payload);
      const minClear = context.SparkCore.clearChunkedState("MIN_STATE", { properties: minimalProps });
      expect(minClear.deletedKeys).toBe(minWrite.chunks + 1);
      expect(Object.keys(minStore)).toEqual([]);
    });

    test("keeps previous state intact if manifest write fails mid-update", () => {
      const { context } = loadCoreContext();
      const store: Record<string, string> = {};
      let failManifestWrite = false;
      const flakyProps = {
        getProperty: (k: string) => store[k] ?? null,
        getProperties: () => ({ ...store }),
        setProperty: (k: string, v: string) => {
          if (failManifestWrite && k === "ATOMIC_STATE") {
            throw new Error("Simulated quota error during manifest write");
          }
          store[k] = v;
        },
        setProperties: (props: Record<string, string>) => {
          Object.assign(store, props);
        },
        deleteProperty: (k: string) => {
          delete store[k];
        },
      };

      const initial = { version: 1, items: Array.from({ length: 30 }, (_, i) => `v1_${i}_${"a".repeat(20)}`) };
      const firstWrite = context.SparkCore.writeChunkedState("ATOMIC_STATE", initial, {
        properties: flakyProps,
        chunkSizeBytes: 256,
      });
      expect(firstWrite.gen).toBe(1);

      failManifestWrite = true;
      const updated = { version: 2, items: Array.from({ length: 30 }, (_, i) => `v2_${i}_${"b".repeat(20)}`) };
      expect(() =>
        context.SparkCore.writeChunkedState("ATOMIC_STATE", updated, {
          properties: flakyProps,
          chunkSizeBytes: 256,
        }),
      ).toThrow(/Simulated quota error/);

      // Previous generation remains completely intact and readable
      expect(context.SparkCore.readChunkedState("ATOMIC_STATE", { properties: flakyProps })).toEqual(initial);

      // A subsequent successful write advances generation and cleans up both gen 1 and orphaned gen 2 chunks
      failManifestWrite = false;
      const recovery = { version: 3, items: ["ok"] };
      const thirdWrite = context.SparkCore.writeChunkedState("ATOMIC_STATE", recovery, {
        properties: flakyProps,
        chunkSizeBytes: 256,
      });
      expect(thirdWrite.gen).toBe(3);
      expect(context.SparkCore.readChunkedState("ATOMIC_STATE", { properties: flakyProps })).toEqual(recovery);
      expect(Object.keys(store).sort()).toEqual(["ATOMIC_STATE", "ATOMIC_STATE__chunk_g3_0"]);
    });

    test("withScriptLock acquires, runs, and releases lock on success and error", () => {
      let tryLockTimeout = -1;
      let releaseCount = 0;
      const { context } = loadCoreContext({
        LockService: {
          getScriptLock: () => ({
            tryLock: (ms: number) => {
              tryLockTimeout = ms;
              return true;
            },
            releaseLock: () => {
              releaseCount++;
            },
          }),
        },
      });

      const value = context.SparkCore.withScriptLock(() => "ok", {
        timeoutMs: 2500,
        contextName: "TestJob",
      });
      expect(value).toBe("ok");
      expect(tryLockTimeout).toBe(2500);
      expect(releaseCount).toBe(1);

      expect(() =>
        context.SparkCore.Harness.withScriptLock(() => {
          throw new Error("boom");
        }, { contextName: "FailingJob" }),
      ).toThrow(/boom/);
      expect(releaseCount).toBe(2);
    });

    test("withScriptLock skips and logs on contention without throwing", () => {
      let ran = false;
      let releaseCount = 0;
      const { context, logs } = loadCoreContext({
        LockService: {
          getScriptLock: () => ({
            tryLock: () => false,
            releaseLock: () => {
              releaseCount++;
            },
          }),
        },
      });

      const result = context.SparkCore.Harness.withScriptLock(
        () => {
          ran = true;
          return "should-not-run";
        },
        { contextName: "ContendedJob", fallbackValue: { status: "LOCKED" } },
      );

      expect(ran).toBe(false);
      expect(releaseCount).toBe(0);
      expect(result).toEqual({ status: "LOCKED" });
      expect(logs.some((l: string) => l.includes("[LOCKED]") && l.includes("ContendedJob"))).toBe(true);
    });

    test("withScriptLock uses options.lock adapter seam directly when provided", () => {
      let globalGetScriptLockCalled = false;
      let tryLockTimeout = -1;
      let releaseCount = 0;
      const { context, logs } = loadCoreContext({
        LockService: {
          getScriptLock: () => {
            globalGetScriptLockCalled = true;
            throw new Error("global LockService should not be used when options.lock is provided");
          },
        },
      });

      const fakeLock = {
        tryLock: (ms: number) => {
          tryLockTimeout = ms;
          return true;
        },
        releaseLock: () => {
          releaseCount++;
        },
      };

      const value = context.SparkCore.Harness.withScriptLock(() => "via-adapter", {
        lock: fakeLock,
        timeoutMs: 1234,
        contextName: "AdapterJob",
      });
      expect(value).toBe("via-adapter");
      expect(globalGetScriptLockCalled).toBe(false);
      expect(tryLockTimeout).toBe(1234);
      expect(releaseCount).toBe(1);

      const contendedLock = {
        tryLock: () => false,
        releaseLock: () => {
          releaseCount++;
        },
      };
      const skipped = context.SparkCore.Harness.withScriptLock(() => "nope", {
        lock: contendedLock,
        contextName: "AdapterContended",
        fallbackValue: { status: "LOCKED" },
      });
      expect(skipped).toEqual({ status: "LOCKED" });
      expect(releaseCount).toBe(1);
      expect(logs.some((l: string) => l.includes("[LOCKED]") && l.includes("AdapterContended"))).toBe(true);
    });
  });

  describe("Control Plane (isPipelinePaused & logRunTelemetry)", () => {
    function makeProps(map: Record<string, string>) {
      return {
        getProperty: (k: string) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null),
      };
    }

    test("isPipelinePaused returns { paused: false } when SYSTEM_STATE_MACHINE is ACTIVE", () => {
      const logs: string[] = [];
      const { context } = loadCoreContext({
        Logger: { log: (m: string) => logs.push(m) },
        PropertiesService: { getScriptProperties: () => makeProps({ CONTROL_PLANE_SHEET_ID: "cp-123" }) },
        SpreadsheetApp: {
          openById: (id: string) => {
            expect(id).toBe("cp-123");
            return {
              getSheetByName: (name: string) =>
                name === "System_Config"
                  ? {
                      getDataRange: () => ({
                        getValues: () => [
                          ["Key", "Value", "Reason"],
                          ["SYSTEM_STATE_MACHINE", "ACTIVE", ""],
                        ],
                      }),
                    }
                  : null,
            };
          },
        },
      });

      expect(context.SparkCore.isPipelinePaused("my-pipeline")).toEqual({ paused: false });
      expect(logs.length).toBe(0);
    });

    test("isPipelinePaused returns { paused: true, reason } when SYSTEM_STATE_MACHINE is PAUSED", () => {
      const { context } = loadCoreContext({
        PropertiesService: { getScriptProperties: () => makeProps({ CONTROL_PLANE_SHEET_ID: "cp-123" }) },
        SpreadsheetApp: {
          openById: () => ({
            getSheetByName: (name: string) =>
              name === "System_Config"
                ? {
                    getDataRange: () => ({
                      getValues: () => [["SYSTEM_STATE_MACHINE", "PAUSED", "Maintenance window"]],
                    }),
                  }
                : null,
          }),
        },
      });

      expect(context.SparkCore.Harness.isPipelinePaused("my-pipeline")).toEqual({
        paused: true,
        reason: "Maintenance window",
      });
    });

    test("isPipelinePaused returns { paused: true } without reason when reason cell is empty", () => {
      const { context } = loadCoreContext({
        SpreadsheetApp: {
          openById: (id: string) => {
            expect(id).toBe("override-id");
            return {
              getSheetByName: () => ({
                getDataRange: () => ({
                  getValues: () => [["SYSTEM_STATE_MACHINE", "paused"]],
                }),
              }),
            };
          },
        },
      });

      expect(context.SparkCore.isPipelinePaused("p1", { spreadsheetId: "override-id" })).toEqual({
        paused: true,
      });
    });

    test("isPipelinePaused fails open when CONTROL_PLANE_SHEET_ID is unset", () => {
      const logs: string[] = [];
      const { context } = loadCoreContext({
        Logger: { log: (m: string) => logs.push(m) },
        PropertiesService: { getScriptProperties: () => makeProps({}) },
      });

      expect(context.SparkCore.isPipelinePaused("p1")).toEqual({ paused: false });
      expect(logs.some((l) => l.includes("[WARN]") && l.includes("CONTROL_PLANE_SHEET_ID"))).toBe(true);
    });

    test("isPipelinePaused fails open when Control Plane spreadsheet is unreachable", () => {
      const logs: string[] = [];
      const { context } = loadCoreContext({
        Logger: { log: (m: string) => logs.push(m) },
        PropertiesService: { getScriptProperties: () => makeProps({ CONTROL_PLANE_SHEET_ID: "bad-id" }) },
        SpreadsheetApp: {
          openById: () => {
            throw new Error("Permission denied");
          },
        },
      });

      expect(context.SparkCore.isPipelinePaused("p1")).toEqual({ paused: false });
      expect(logs.some((l) => l.includes("[WARN]") && l.includes("Permission denied"))).toBe(true);
    });

    test("logRunTelemetry appends a 10-column row to Run_Telemetry via SheetKit.batchAppendRows", () => {
      const appended: any[][] = [];
      const fakeSheet = {
        name: "Run_Telemetry",
        getLastRow: () => 1,
        getMaxRows: () => 100,
        getRange: (_r: number, _c: number, _nr: number, _nc: number) => ({
          setValues: (vals: any[][]) => {
            appended.push(...vals);
          },
        }),
      };
      const { context } = loadCoreContext({
        PropertiesService: { getScriptProperties: () => makeProps({ CONTROL_PLANE_SHEET_ID: "cp-123" }) },
        SpreadsheetApp: {
          openById: (id: string) => {
            expect(id).toBe("cp-123");
            return {
              getSheetByName: (name: string) => (name === "Run_Telemetry" ? fakeSheet : null),
            };
          },
        },
      });

      const ok = context.SparkCore.logRunTelemetry({
        runTimestamp: "2026-12-28T00:00:00.000Z",
        pipelineName: "Test-Pipeline",
        executionEngine: "Apps Script",
        status: "SUCCESS",
        itemsProcessed: 12,
        itemsQueued: 3,
        tokensModel: "1500 / gemini-2.5-flash",
        errors: "",
        outputLink: "https://example.com",
        summary: "Processed 12 items",
      });

      expect(ok).toBe(true);
      expect(appended).toEqual([
        [
          "2026-12-28T00:00:00.000Z",
          "Test-Pipeline",
          "Apps Script",
          "SUCCESS",
          12,
          3,
          "1500 / gemini-2.5-flash",
          "",
          "https://example.com",
          "Processed 12 items",
        ],
      ]);
    });

    test("logRunTelemetry no-ops and returns false when CONTROL_PLANE_SHEET_ID is unset or unreachable", () => {
      const logs: string[] = [];
      const { context: unsetCtx } = loadCoreContext({
        Logger: { log: (m: string) => logs.push(m) },
        PropertiesService: { getScriptProperties: () => makeProps({}) },
      });
      expect(unsetCtx.SparkCore.logRunTelemetry({ status: "SUCCESS" })).toBe(false);
      expect(logs.some((l) => l.includes("[WARN]") && l.includes("CONTROL_PLANE_SHEET_ID"))).toBe(true);

      const errLogs: string[] = [];
      const { context: errCtx } = loadCoreContext({
        Logger: { log: (m: string) => errLogs.push(m) },
        PropertiesService: { getScriptProperties: () => makeProps({ CONTROL_PLANE_SHEET_ID: "bad-id" }) },
        SpreadsheetApp: {
          openById: () => {
            throw new Error("Timed out");
          },
        },
      });
      expect(errCtx.SparkCore.logRunTelemetry({ status: "ERROR" })).toBe(false);
      expect(errLogs.some((l) => l.includes("[WARN]") && l.includes("Timed out"))).toBe(true);
    });

    test("isPipelinePaused and logRunTelemetry fail open when PropertiesService throws", () => {
      const logs: string[] = [];
      const { context } = loadCoreContext({
        Logger: { log: (m: string) => logs.push(m) },
        PropertiesService: {
          getScriptProperties: () => {
            throw new Error("Properties quota exceeded");
          },
        },
      });
      expect(context.SparkCore.isPipelinePaused("Test-Pipeline")).toEqual({ paused: false });
      expect(context.SparkCore.logRunTelemetry({ status: "SUCCESS" })).toBe(false);
      expect(logs.filter((l) => l.includes("Properties quota exceeded")).length).toBe(2);
    });

    test("logRunTelemetry sanitizes formula-injection prefixes in appendRow fallback and skips missing tab", () => {
      const appended: any[][] = [];
      const mockSheet = { appendRow: (row: any[]) => appended.push(row) };
      const { context } = loadCoreContext({
        PropertiesService: { getScriptProperties: () => makeProps({ CONTROL_PLANE_SHEET_ID: "cp-id" }) },
        SpreadsheetApp: {
          openById: () => ({
            getSheetByName: (name: string) => (name === "Run_Telemetry" ? mockSheet : null),
          }),
        },
      });
      const ok = context.Harness.logRunTelemetry({
        runTimestamp: "2026-12-28T00:00:00.000Z",
        pipelineName: "=cmd()",
        status: "+OK",
        errors: "-err",
        summary: "@mention",
      });
      expect(ok).toBe(true);
      expect(appended.length).toBe(1);
      expect(appended[0]![1]).toBe("'=cmd()");
      expect(appended[0]![3]).toBe("'+OK");
      expect(appended[0]![7]).toBe("'-err");
      expect(appended[0]![9]).toBe("'@mention");

      const logs: string[] = [];
      const { context: missingTabCtx } = loadCoreContext({
        Logger: { log: (m: string) => logs.push(m) },
        PropertiesService: { getScriptProperties: () => makeProps({ CONTROL_PLANE_SHEET_ID: "cp-id" }) },
        SpreadsheetApp: {
          openById: () => ({ getSheetByName: () => null }),
        },
      });
      expect(missingTabCtx.Harness.logRunTelemetry({ status: "SUCCESS" })).toBe(false);
      expect(logs.some((l) => l.includes("missing tab 'Run_Telemetry'"))).toBe(true);
    });

    test("logRunTelemetry aligns row under Run Timestamp header when Column A is a leading spacer", () => {
      const appended: any[][] = [];
      const mockSheet = {
        getLastColumn: () => 11,
        getRange: (row: number, col: number, numRows: number, numCols: number) => {
          expect(row).toBe(1);
          expect(col).toBe(1);
          expect(numRows).toBe(1);
          expect(numCols).toBe(11);
          return {
            getValues: () => [["", "Run Timestamp", "Pipeline", "Engine", "Status"]],
          };
        },
        appendRow: (row: any[]) => appended.push(row),
      };
      const { context } = loadCoreContext({
        PropertiesService: { getScriptProperties: () => makeProps({ CONTROL_PLANE_SHEET_ID: "cp-id" }) },
        SpreadsheetApp: {
          openById: () => ({
            getSheetByName: (name: string) => (name === "Run_Telemetry" ? mockSheet : null),
          }),
        },
      });
      const ok = context.Harness.logRunTelemetry({
        runTimestamp: "2026-12-28T01:00:00.000Z",
        pipelineName: "Aligned-Pipeline",
        status: "SUCCESS",
      });
      expect(ok).toBe(true);
      expect(appended.length).toBe(1);
      expect(appended[0]![0]).toBe("");
      expect(appended[0]![1]).toBe("2026-12-28T01:00:00.000Z");
      expect(appended[0]![2]).toBe("Aligned-Pipeline");
      expect(appended[0]![4]).toBe("SUCCESS");
    });
  });
});
