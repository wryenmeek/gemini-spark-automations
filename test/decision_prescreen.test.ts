import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

// Issue #3: gemini-decision-1 Rule 1 pre-screen (writing-style-index) and tighter
// GeminiFleet model discovery filtering.

const repoRoot = path.join(import.meta.dir, "..");
const coreFiles = ["GeminiFleet.js", "DriveMetadata.js", "DriveUtils.js", "SheetKit.js", "Harness.js", "SparkCore.js"];
const coreCode = coreFiles.map((f) => fs.readFileSync(path.join(repoRoot, "core", "src", f), "utf-8"));
const wsiCode = fs.readFileSync(path.join(repoRoot, "projects", "writing-style-index", "Code.gs"), "utf-8");

type FetchCall = { url: string; options: any };
type FetchHandler = (url: string, options: any) => { code: number; body: any };

function loadContext(fetchHandler: FetchHandler, opts: { withPipeline?: boolean; mocks?: Record<string, any> } = {}) {
  const logs: string[] = [];
  const calls: FetchCall[] = [];
  const cacheStore: Record<string, string> = {};
  const cacheTtl: Record<string, number> = {};
  const props: Record<string, string> = {};

  const context: Record<string, any> = {
    Logger: { log: (msg: string) => logs.push(String(msg)) },
    Utilities: {
      formatDate: (d: Date, _tz: string, fmt: string) =>
        fmt === "yyyy" ? String(new Date(d).getUTCFullYear()) : new Date(d).toISOString().slice(0, 10),
      sleep: () => {},
      base64Encode: (b: number[]) => Buffer.from(b).toString("base64"),
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k: string) => cacheStore[k] ?? null,
        put: (k: string, v: string, ttl: number) => {
          cacheStore[k] = v;
          cacheTtl[k] = ttl;
        },
        remove: (k: string) => {
          delete cacheStore[k];
        },
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k: string) => props[k] ?? null,
        setProperty: (k: string, v: string) => {
          props[k] = v;
        },
        deleteProperty: (k: string) => {
          delete props[k];
        },
        getProperties: () => ({ ...props }),
      }),
    },
    UrlFetchApp: {
      fetch: (url: string, options: any) => {
        calls.push({ url, options });
        const res = fetchHandler(url, options);
        const text = typeof res.body === "string" ? res.body : JSON.stringify(res.body);
        return { getResponseCode: () => res.code, getContentText: () => text };
      },
    },
    Session: { getScriptTimeZone: () => "America/New_York" },
    MimeType: { GOOGLE_DOCS: "application/vnd.google-apps.document", GOOGLE_SLIDES: "application/vnd.google-apps.presentation" },
    console,
    Date,
    Set,
    Map,
    JSON,
    Math,
    RegExp,
    Intl,
    parseFloat,
    parseInt,
    isFinite,
    String,
    Number,
    Boolean,
    Array,
    Object,
    Error,
    ReferenceError,
    ...(opts.mocks ?? {}),
  };
  vm.createContext(context);
  for (const code of coreCode) vm.runInContext(code, context);
  if (opts.withPipeline) vm.runInContext(wsiCode, context);
  return { context, logs, calls, cacheStore, cacheTtl, props };
}

const generateContent = (m: string) => ({ name: `models/${m}`, supportedGenerationMethods: ["generateContent", "countTokens"] });

describe("GeminiFleet discovery filter (issue #3)", () => {
  test("isDiscoverableModelName keeps general chat models and drops single-modality / non-generative endpoints", () => {
    const { context } = loadContext(() => ({ code: 404, body: "" }));
    const fleet = context.GeminiFleet;

    for (const keep of [
      "gemini-3.8-flash",
      "models/gemini-2.5-flash-lite",
      "gemini-2.5-pro",
      "gemini-flash-latest",
      "gemini-3.1-pro-preview",
      "gemini-exp-1206",
    ]) {
      expect(fleet.isDiscoverableModelName(keep)).toBe(true);
    }

    for (const drop of [
      "gemini-2.5-flash-preview-tts",
      "gemini-2.5-flash-image",
      "gemini-2.0-flash-preview-image-generation",
      "imagen-4.0-generate-001",
      "lyria-realtime-exp",
      "gemini-robotics-er-1.5-preview",
      "gemini-embedding-001",
      "text-embedding-004",
      "gemini-2.5-flash-native-audio-preview-09-2025",
      "gemini-live-2.5-flash-preview",
      "veo-3.0-generate-001",
      "gemini-decision-1",
      "gemma-3-27b-it",
      "learnlm-2.0-flash-experimental",
      "gemini-2.5-computer-use-preview-10-2025",
      "nano-banana-pro-preview",
      "",
    ]) {
      expect(fleet.isDiscoverableModelName(drop)).toBe(false);
    }

    for (const kw of ["tts", "image", "lyria", "robotics", "embedding"]) {
      expect(fleet.EXCLUDED_KEYWORDS).toContain(kw);
    }
  });

  test("discoverAvailableModels excludes generateContent-capable tts/image/robotics/embedding/live/decision models", () => {
    const models = [
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.5-flash-preview-tts",
      "gemini-2.5-flash-image",
      "gemini-robotics-er-1.5-preview",
      "gemini-embedding-001",
      "gemini-live-2.5-flash-preview",
      "gemini-decision-1",
      "learnlm-2.0-flash-experimental",
      "gemini-3.8-flash",
    ].map(generateContent);
    const { context } = loadContext(() => ({ code: 200, body: { models } }));

    expect(context.GeminiFleet.discoverAvailableModels("key", { bypassCache: true })).toEqual([
      "gemini-3.8-flash",
      "gemini-2.5-flash",
      "gemini-2.5-pro",
    ]);
  });

  test("a discovery list cached before the filter change is re-filtered on read", () => {
    const { context, cacheStore, calls } = loadContext(() => ({ code: 500, body: "" }));
    cacheStore["DISCOVERED_GEMINI_MODELS"] = JSON.stringify(["gemini-2.5-flash", "gemini-live-2.5-flash-preview", "gemini-decision-1"]);
    expect(context.GeminiFleet.discoverAvailableModels("key")).toEqual(["gemini-2.5-flash"]);
    expect(calls.length).toBe(0);
  });

  test("daily-quota bans on discovered models still last until Pacific midnight", () => {
    const models = ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-preview-tts"].map(generateContent);
    const { context, cacheTtl, props } = loadContext(() => ({ code: 200, body: { models } }));
    const fleet = context.GeminiFleet;

    const before = Date.now();
    fleet.markModelDailyExhausted("gemini-2.5-flash");
    const secondsLeft = fleet.getSecondsUntilPacificMidnight();
    const reset = parseInt(props["DAILY_EXHAUSTED_gemini-2.5-flash"]!, 10);
    expect(Math.abs(reset - (before + secondsLeft * 1000))).toBeLessThan(5000);
    expect(cacheTtl["DAILY_EXHAUSTED_gemini-2.5-flash"]).toBe(Math.min(21600, secondsLeft));

    expect(fleet.getDynamicModelLadder("key", fleet.DEFAULT_MODEL_LADDER.slice())).toEqual(["gemini-2.5-pro"]);
  });
});

describe("GeminiFleet.callDecisionsAPI (gemini-decision-1 /v1beta/decisions)", () => {
  const questions = { q: { type: "choice", instructions: "Pick one.", criteria: { a: "A" } } };
  const input = "hello";

  test("posts model/input/questions to /v1beta/decisions with header auth and returns answers", () => {
    const { context, calls } = loadContext(() => ({
      code: 200,
      body: { answers: { q: { choice: "a", confidence: 0.93, probabilities: { a: 0.93 } } }, usage: { total_input_tokens: 12, total_output_tokens: 0 } },
    }));
    const res = context.SparkCore.callDecisionsAPI(input, questions, "secret-key");

    expect(res.ok).toBe(true);
    expect(res.model).toBe("gemini-decision-1");
    expect(res.usage).toEqual({ total_input_tokens: 12, total_output_tokens: 0 });
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(calls[0]!.url).not.toContain("key=");
    expect(calls[0]!.options.headers["x-goog-api-key"]).toBe("secret-key");
    expect(JSON.parse(calls[0]!.options.payload)).toEqual({ model: "gemini-decision-1", input, questions });
    expect(context.SparkCore.getChoiceDecision(res.results, "q")).toEqual({
      selectedOptionId: "a",
      confidence: 0.93,
      probabilities: { a: 0.93 },
    });
  });

  test("returns ok:false instead of throwing on HTTP errors, malformed bodies, and exceptions", () => {
    const cases: Array<[FetchHandler, string]> = [
      [() => ({ code: 404, body: "not found" }), "HTTP_404"],
      [() => ({ code: 200, body: { candidates: [] } }), "MALFORMED_RESPONSE"],
      [() => ({ code: 200, body: "not json" }), "EXCEPTION"],
      [
        () => {
          throw new Error("network down");
        },
        "EXCEPTION",
      ],
    ];
    for (const [handler, reason] of cases) {
      const { context } = loadContext(handler);
      expect(context.GeminiFleet.callDecisionsAPI(input, questions, "k")).toEqual(expect.objectContaining({ ok: false, reason }));
    }
    const { context, calls } = loadContext(() => ({ code: 200, body: {} }));
    expect(context.GeminiFleet.callDecisionsAPI(input, questions, "").reason).toBe("NO_API_KEY");
    expect(calls.length).toBe(0);
  });

  test("a daily-quota 429 bans gemini-decision-1 until Pacific midnight and later calls skip the network", () => {
    const { context, calls, props } = loadContext(() => ({ code: 429, body: "Quota exceeded: requests per day limit: 0" }));
    const fleet = context.GeminiFleet;

    expect(fleet.callDecisionsAPI(input, questions, "k").reason).toBe("DAILY_QUOTA");
    expect(fleet.isModelDailyExhausted("gemini-decision-1")).toBe(true);
    expect(props["DAILY_EXHAUSTED_gemini-decision-1"]).toBeDefined();

    expect(fleet.callDecisionsAPI(input, questions, "k").reason).toBe("DAILY_QUOTA_BANNED");
    expect(calls.length).toBe(1);
  });

  test("getChoiceDecision returns null for missing or malformed answers", () => {
    const { context } = loadContext(() => ({ code: 404, body: "" }));
    const get = context.GeminiFleet.getChoiceDecision;
    expect(get(undefined, "q")).toBeNull();
    expect(get({}, "q")).toBeNull();
    expect(get({ q: { confidence: 0.9 } }, "q")).toBeNull();
    expect(get({ q: { choice: "a" } }, "q")).toBeNull();
  });

  test("getChoiceDecision returns null when confidence is outside 0.0 - 1.0", () => {
    const { context } = loadContext(() => ({ code: 404, body: "" }));
    const get = context.GeminiFleet.getChoiceDecision;
    for (const bad of [55, 95, 1.01, -0.1, "high", null, Number.NaN]) {
      expect(get({ q: { choice: "a", confidence: bad } }, "q")).toBeNull();
    }
    for (const good of [0, 0.5, 1, "0.9"]) {
      expect(get({ q: { choice: "a", confidence: good } }, "q")?.confidence).toBe(Number(good));
    }
  });
});

// ---------------------------------------------------------------------------
// writing-style-index pipeline
// ---------------------------------------------------------------------------

function decideResponse(choice: string, confidence: number) {
  return { code: 200, body: { answers: { rule1_authorship: { choice, confidence, probabilities: {} } } } };
}

describe("writing-style-index prescreenRule1WithDecisions", () => {
  function prescreen(handler: FetchHandler, setup: (props: Record<string, string>) => void = () => {}) {
    const loaded = loadContext(handler, { withPipeline: true });
    loaded.props["GEMINI_API_KEY"] = "k";
    setup(loaded.props);
    const verdict = loaded.context.prescreenRule1WithDecisions("Some text", "Doc", { CONFIDENCE_THRESHOLD: 0.9 });
    return { verdict, calls: loaded.calls, logs: loaded.logs, loaded };
  }

  test("shadow mode calls /v1beta/decisions and logs the verdict but returns null", () => {
    const run = prescreen(() => decideResponse("ai_generated", 0.97), (p) => (p["RULE1_DECISIONS_PRESCREEN"] = "shadow"));
    expect(run.verdict).toBeNull();
    expect(run.calls.length).toBe(1);
    expect(run.logs.some((l) => l.includes("SHADOW") && l.includes("ai_generated") && l.includes("would reject"))).toBe(true);
  });

  test("after one failed call the pre-screen stays off for the rest of the run", () => {
    const run = prescreen(() => ({ code: 403, body: "forbidden" }));
    expect(run.verdict).toBeNull();
    const again = run.loaded.context.prescreenRule1WithDecisions("More text", "Doc 2", {});
    expect(again).toBeNull();
    expect(run.calls.length).toBe(1);
    expect(run.logs.some((l) => l.includes("Off for the rest of this run after HTTP_403"))).toBe(true);
  });

  test("a confident ai_generated answer is a Rule 1 rejection", () => {
    const { verdict, calls } = prescreen(() => decideResponse("ai_generated", 0.97));
    expect(verdict).toEqual({ isAiGenerated: true, hasAmbiguity: false, selected: "ai_generated", confidence: 0.97 });
    expect(calls.map((c) => c.url)).toEqual(["https://generativelanguage.googleapis.com/v1beta/decisions"]);
    const body = JSON.parse(calls[0]!.options.payload);
    expect(body.questions.rule1_authorship.type).toBe("choice");
    expect(typeof body.questions.rule1_authorship.instructions).toBe("string");
    expect(body.questions.rule1_authorship.instructions.length).toBeGreaterThan(0);
    expect(Object.keys(body.questions.rule1_authorship.criteria)).toEqual([
      "human_authored",
      "ai_generated",
      "ambiguous",
    ]);
  });

  test("low-confidence ai_generated and ambiguous answers keep the sample but flag ambiguity", () => {
    expect(prescreen(() => decideResponse("ai_generated", 0.6)).verdict).toEqual(
      expect.objectContaining({ isAiGenerated: false, hasAmbiguity: true })
    );
    expect(prescreen(() => decideResponse("ambiguous", 0.99)).verdict).toEqual(
      expect.objectContaining({ isAiGenerated: false, hasAmbiguity: true })
    );
    expect(prescreen(() => decideResponse("human_authored", 0.95)).verdict).toEqual(
      expect.objectContaining({ isAiGenerated: false, hasAmbiguity: false })
    );
  });

  test("errors, missing answers, a missing key, or the off switch return null (full extraction path)", () => {
    expect(prescreen(() => ({ code: 503, body: "unavailable" })).verdict).toBeNull();
    expect(prescreen(() => ({ code: 200, body: { answers: {} } })).verdict).toBeNull();
    const noKey = prescreen(() => decideResponse("ai_generated", 0.99), (p) => delete p["GEMINI_API_KEY"]);
    expect(noKey.verdict).toBeNull();
    expect(noKey.calls.length).toBe(0);
    const off = prescreen(() => decideResponse("ai_generated", 0.99), (p) => (p["RULE1_DECISIONS_PRESCREEN"] = "off"));
    expect(off.verdict).toBeNull();
    expect(off.calls.length).toBe(0);
  });
});

// Minimal in-memory Spreadsheet for scanAndIndexWritingSamples.
function makeSpreadsheet(initial: Record<string, any[][]>) {
  const sheets: Record<string, any[][]> = {};
  const chain: any = new Proxy(function () {}, { get: () => () => chain, apply: () => chain });

  function sheetFor(name: string): any {
    const rows = sheets[name]!;
    const range = (r: number, c: number, nr = 1, nc = 1) => ({
      getValues: () =>
        Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => rows[r - 1 + i]?.[c - 1 + j] ?? "")),
      setValues: (vals: any[][]) =>
        vals.forEach((row, i) => {
          rows[r - 1 + i] = rows[r - 1 + i] ?? [];
          row.forEach((v, j) => (rows[r - 1 + i]![c - 1 + j] = v));
        }),
      setValue: (v: any) => {
        rows[r - 1] = rows[r - 1] ?? [];
        rows[r - 1]![c - 1] = v;
      },
      setFontWeight: () => chain,
      setDataValidation: () => chain,
    });
    const base: Record<string, any> = {
      getName: () => name,
      appendRow: (row: any[]) => rows.push(row),
      getLastRow: () => rows.length,
      getLastColumn: () => rows.reduce((m, r) => Math.max(m, r.length), 0),
      getMaxRows: () => 1000,
      getMaxColumns: () => 26,
      getRange: range,
      getDataRange: () => ({ getValues: () => rows.map((r) => r.slice()) }),
    };
    return new Proxy(base, { get: (t, p: string) => (p in t ? t[p] : () => chain) });
  }

  for (const [name, rows] of Object.entries(initial)) sheets[name] = rows.map((r) => r.slice());
  const ss = {
    getSheetByName: (name: string) => (sheets[name] ? sheetFor(name) : null),
    insertSheet: (name: string) => {
      sheets[name] = [];
      return sheetFor(name);
    },
  };
  return { ss, sheets, chain };
}

describe("writing-style-index scanAndIndexWritingSamples with the Rule 1 pre-screen", () => {
  const prose = (seed: string) => Array.from({ length: 200 }, (_, i) => `${seed}${i % 7}`).join(" ");

  function runScan(decide: (title: string) => { code: number; body: any }, extraSheets: Record<string, any[][]> = {}) {
    const owner = "owner@example.invalid";
    const files = [
      { id: "1AiAiAiAiAiAiAiAiAiAiAiAiAiAiAi", name: "Generated Spec", text: prose("spec") },
      { id: "1HuHuHuHuHuHuHuHuHuHuHuHuHuHuHu", name: "Field Notes Essay", text: prose("essay") },
    ].map((f) => ({
      getId: () => f.id,
      getName: () => f.name,
      getUrl: () => `https://docs.example.invalid/${f.id}`,
      getOwner: () => ({ getEmail: () => owner }),
      getParents: () => {
        let done = false;
        return { hasNext: () => !done, next: () => ((done = true), { getId: () => "folder-1" }) };
      },
      getDescription: () => "",
      setDescription: () => {},
      getMimeType: () => "text/plain",
      getBlob: () => ({ getDataAsString: () => f.text }),
      getEditors: () => [],
      getDateCreated: () => new Date("2024-03-01T00:00:00Z"),
    }));

    const { ss, sheets, chain } = makeSpreadsheet({
      "Master Index": [["Title"], ["Header row 2"]],
      "Rejected Files": [["Title"]],
      ...extraSheets,
    });
    let searchCount = 0;
    const loaded = loadContext(
      (url, options) => {
        if (url.includes("/v1beta/decisions")) {
          const text: string = JSON.parse(options.payload).input;
          return decide(text.split("\n")[0]!.replace("Document Title: ", ""));
        }
        if (url.includes(":generateContent")) {
          const classification = {
            isAiGenerated: false,
            rejectionReason: "",
            hasAmbiguity: false,
            audience: "Peers",
            topic: "Field Notes",
            style: "Narrative",
            tone: "Warm",
            exemplaryQuote: "essay0 essay1",
            strategicNotes: "Voice sample",
            confidenceScore: 0.97,
          };
          return { code: 200, body: { candidates: [{ content: { parts: [{ text: JSON.stringify(classification) }] } }] } };
        }
        if (url.includes("/v1beta/models?")) {
          return { code: 200, body: { models: [generateContent("gemini-2.5-flash")] } };
        }
        return { code: 404, body: "unexpected" };
      },
      {
        withPipeline: true,
        mocks: {
          SpreadsheetApp: { openById: () => ss, newDataValidation: () => chain },
          DriveApp: {
            searchFiles: () => {
              const list = searchCount++ === 0 ? files.slice() : [];
              return { hasNext: () => list.length > 0, next: () => list.shift() };
            },
            getRootFolder: () => ({ getId: () => "root-id" }),
            getFileById: (id: string) => files.find((f) => f.getId() === id),
          },
        },
      }
    );
    loaded.props["GEMINI_API_KEY"] = "k";
    loaded.props["SHEET_REMEDIATED_V2_2"] = "true";
    vm.runInContext(`DEFAULT_CONFIG.PRIMARY_USER_EMAIL = ${JSON.stringify(owner)}; DEFAULT_CONFIG.RATE_LIMIT_DELAY_MS = 0;`, loaded.context);
    loaded.context.scanAndIndexWritingSamples();

    const endpoint = (c: FetchCall) => (c.url.match(/:(\w+)$/) ?? [])[1] ?? "list";
    return {
      sheets,
      logs: loaded.logs,
      decideCalls: loaded.calls.filter((c) => c.url.includes("/v1beta/decisions")).length,
      generateCalls: loaded.calls.filter((c) => endpoint(c) === "generateContent").length,
    };
  }

  test("an AI-flagged sample is rejected with 0 generateContent calls; the human sample is still extracted", () => {
    const run = runScan((title) => (title === "Generated Spec" ? decideResponse("ai_generated", 0.98) : decideResponse("human_authored", 0.95)));

    expect(run.decideCalls).toBe(2);
    expect(run.generateCalls).toBe(1);
    const rejected = run.sheets["Rejected Files"]!.slice(1);
    expect(rejected.length).toBe(1);
    expect(rejected[0]![0]).toBe("Generated Spec");
    expect(rejected[0]![8]).toBe("Excluded by gemini-decision-1 Rule 1 pre-screen (confidence 0.98).");
    const master = run.sheets["Master Index"]!.slice(2);
    expect(master.map((r) => r[0])).toEqual(["Field Notes Essay"]);
  });

  test("an ambiguous pre-screen answer routes an otherwise high-confidence sample to Review_Queue", () => {
    const run = runScan((title) => (title === "Generated Spec" ? decideResponse("ai_generated", 0.98) : decideResponse("ambiguous", 0.8)));
    expect(run.generateCalls).toBe(1);
    expect(run.sheets["Master Index"]!.slice(2)).toEqual([]);
    expect(run.sheets["Review_Queue"]!.slice(1).map((r) => r[0])).toEqual(["Field Notes Essay"]);
  });

  test("the pre-screen tag write is gated on file ownership", () => {
    const src = wsiCode.replace(/\r\n/g, "\n");
    expect(src).toMatch(/const isOwned = ownerEmail\.toLowerCase\(\) === config\.PRIMARY_USER_EMAIL\.toLowerCase\(\);/);
    expect(src).toMatch(/if \(isOwned\) \{\s*try \{\s*tagAsAiGenerated\(fileId, 'gemini_decision', \[\]\);/);
    const ungated = src.match(/\n\s*try \{\s*tagAsAiGenerated\(fileId, 'gemini_decision'/g) ?? [];
    expect(ungated.length).toBe(src.match(/if \(isOwned\) \{\s*try \{\s*tagAsAiGenerated\(fileId, 'gemini_decision'/g)!.length);
  });

  test("the scan's rejection cut-off comes from AI_REJECTION_CONFIDENCE_THRESHOLD, not CONFIDENCE_THRESHOLD", () => {
    const header = ["Setting Key", "Value", "Description"];
    const decide = (title: string) =>
      title === "Generated Spec" ? decideResponse("ai_generated", 0.8) : decideResponse("human_authored", 0.95);

    // A lowered auto-index bar with no AI_REJECTION row: the 0.90 default keeps the 0.80 answer.
    const lowered = runScan(decide, { System_Config: [header, ["CONFIDENCE_THRESHOLD", "0.5", ""]] });
    expect(lowered.sheets["Rejected Files"]!.slice(1)).toEqual([]);
    expect(lowered.generateCalls).toBe(2);

    // An AI_REJECTION row at 0.75 rejects the same answer.
    const tuned = runScan(decide, {
      System_Config: [header, ["CONFIDENCE_THRESHOLD", "0.9", ""], ["AI_REJECTION_CONFIDENCE_THRESHOLD", "0.75", ""]],
    });
    expect(tuned.sheets["Rejected Files"]!.slice(1).map((r) => r[0])).toEqual(["Generated Spec"]);
    expect(tuned.generateCalls).toBe(1);
  });

  test("an out-of-range confidence (0-100 scale) never rejects; samples fall back to full extraction", () => {
    const run = runScan(() => decideResponse("ai_generated", 95));
    expect(run.decideCalls).toBe(1);
    expect(run.generateCalls).toBe(2);
    expect(run.sheets["Rejected Files"]!.slice(1)).toEqual([]);
  });

  test("when the Decisions API fails, every sample falls back to full extraction", () => {
    const run = runScan(() => ({ code: 500, body: "internal" }));
    // The first failure turns the pre-screen off for the rest of the run.
    expect(run.decideCalls).toBe(1);
    expect(run.generateCalls).toBe(2);
    expect(run.sheets["Rejected Files"]!.slice(1)).toEqual([]);
    expect(run.sheets["Master Index"]!.slice(2).map((r) => r[0])).toEqual(["Generated Spec", "Field Notes Essay"]);
    expect(run.logs.some((l) => l.includes("[RULE1_PRESCREEN] Skipped") && l.includes("HTTP_500"))).toBe(true);
  });
});

// The AI-rejection cut-off is its own System_Config setting, so lowering CONFIDENCE_THRESHOLD
// (auto-index bar) does not also reject human writing at lower pre-screen confidence.
describe("writing-style-index AI_REJECTION_CONFIDENCE_THRESHOLD", () => {
  const header = ["Setting Key", "Value", "Description"];

  function loadConfig(rows: any[][] | null) {
    const loaded = loadContext(() => ({ code: 404, body: "" }), { withPipeline: true });
    const { ss, sheets, chain } = makeSpreadsheet(rows ? { System_Config: [header, ...rows] } : {});
    loaded.context.SpreadsheetApp = { newDataValidation: () => chain };
    return { config: loaded.context.loadSystemConfig(ss), sheets, context: loaded.context };
  }

  test("defaults to the current CONFIDENCE_THRESHOLD default", () => {
    const { context } = loadConfig(null);
    const defaults = vm.runInContext("DEFAULT_CONFIG", context);
    expect(defaults.AI_REJECTION_CONFIDENCE_THRESHOLD).toBe(0.9);
    expect(defaults.AI_REJECTION_CONFIDENCE_THRESHOLD).toBe(defaults.CONFIDENCE_THRESHOLD);
  });

  test("a new System_Config tab is seeded with the setting at its default", () => {
    const { config, sheets } = loadConfig(null);
    const row = sheets["System_Config"]!.find((r) => r[0] === "AI_REJECTION_CONFIDENCE_THRESHOLD");
    expect(row?.[1]).toBe("0.9");
    expect(config.AI_REJECTION_CONFIDENCE_THRESHOLD).toBe(0.9);
  });

  test("a live sheet without the row falls back to the default, even when CONFIDENCE_THRESHOLD is edited", () => {
    const { config } = loadConfig([["CONFIDENCE_THRESHOLD", "0.6", ""]]);
    expect(config.CONFIDENCE_THRESHOLD).toBe(0.6);
    expect(config.AI_REJECTION_CONFIDENCE_THRESHOLD).toBe(0.9);
  });

  test("a valid sheet value is used and leaves CONFIDENCE_THRESHOLD alone", () => {
    const { config } = loadConfig([
      ["CONFIDENCE_THRESHOLD", "0.9", ""],
      ["AI_REJECTION_CONFIDENCE_THRESHOLD", "0.97", ""],
    ]);
    expect(config.AI_REJECTION_CONFIDENCE_THRESHOLD).toBe(0.97);
    expect(config.CONFIDENCE_THRESHOLD).toBe(0.9);
    expect(loadConfig([["AI_REJECTION_CONFIDENCE_THRESHOLD", 0.75, ""]]).config.AI_REJECTION_CONFIDENCE_THRESHOLD).toBe(0.75);
    expect(loadConfig([["AI_REJECTION_CONFIDENCE_THRESHOLD", "1", ""]]).config.AI_REJECTION_CONFIDENCE_THRESHOLD).toBe(1);
  });

  test("blank, non-numeric, or out-of-range values fall back to the default", () => {
    for (const bad of ["", "  ", "high", "1.5", "-0.1", "90", "NaN", "0.8x"]) {
      expect(loadConfig([["AI_REJECTION_CONFIDENCE_THRESHOLD", bad, ""]]).config.AI_REJECTION_CONFIDENCE_THRESHOLD).toBe(0.9);
    }
  });

  test("prescreenRule1WithDecisions rejects by the new setting, not CONFIDENCE_THRESHOLD", () => {
    function verdict(confidence: number, config: Record<string, number>) {
      const loaded = loadContext(() => decideResponse("ai_generated", confidence), { withPipeline: true });
      loaded.props["GEMINI_API_KEY"] = "k";
      return loaded.context.prescreenRule1WithDecisions("Some text", "Doc", config);
    }
    // Lowering the auto-index bar does not lower the rejection bar.
    expect(verdict(0.8, { CONFIDENCE_THRESHOLD: 0.5, AI_REJECTION_CONFIDENCE_THRESHOLD: 0.95 })).toEqual(
      expect.objectContaining({ isAiGenerated: false, hasAmbiguity: true })
    );
    // Raising the auto-index bar does not raise the rejection bar.
    expect(verdict(0.85, { CONFIDENCE_THRESHOLD: 0.99, AI_REJECTION_CONFIDENCE_THRESHOLD: 0.8 })).toEqual(
      expect.objectContaining({ isAiGenerated: true, hasAmbiguity: false })
    );
    // A config without the key (or with a bad value) uses the 0.90 default.
    expect(verdict(0.85, { CONFIDENCE_THRESHOLD: 0.5 })).toEqual(expect.objectContaining({ isAiGenerated: false }));
    expect(verdict(0.92, { CONFIDENCE_THRESHOLD: 0.99 })).toEqual(expect.objectContaining({ isAiGenerated: true }));
    expect(verdict(0.85, { CONFIDENCE_THRESHOLD: 0.5, AI_REJECTION_CONFIDENCE_THRESHOLD: 7 })).toEqual(
      expect.objectContaining({ isAiGenerated: false })
    );
  });
});
