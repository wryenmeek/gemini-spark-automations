import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

/**
 * Writing Style Index regression suite.
 *
 * Loads SparkCore + projects/writing-style-index/Code.gs into one vm context (as the GAS runtime does
 * with the SparkCore library linked) and drives the pipeline against in-memory fakes of SpreadsheetApp,
 * DriveApp, and the Gemini endpoint. Nothing here touches a live Google service.
 */

const repoRoot = path.join(import.meta.dir, "..");
const projectDir = path.join(repoRoot, "projects", "writing-style-index");
const coreDir = path.join(repoRoot, "core", "src");
const coreFiles = ["GeminiFleet.js", "DriveMetadata.js", "DriveUtils.js", "SheetKit.js", "Harness.js", "SparkCore.js"];
const coreSources = coreFiles.map((f) => fs.readFileSync(path.join(coreDir, f), "utf-8"));
const codeSource = fs.readFileSync(path.join(projectDir, "Code.gs"), "utf-8");

const OWNER = "wryenmeek@gmail.com";

// ---------------------------------------------------------------------------
// In-memory Sheets fake
// ---------------------------------------------------------------------------

type Op = { kind: "setValues" | "setNumberFormat" | "setValue"; row: number; col: number; numRows: number; numCols: number; fmt?: string };

class FakeSheet {
  rows: any[][] = [];
  ops: Op[] = [];
  constructor(public name: string, initial: any[][] = []) {
    this.rows = initial.map((r) => [...r]);
  }
  getName() {
    return this.name;
  }
  appendRow(row: any[]) {
    this.rows.push([...row]);
    return this;
  }
  getLastRow() {
    return this.rows.length;
  }
  getLastColumn() {
    return this.rows.reduce((m, r) => Math.max(m, r.length), 0);
  }
  setFrozenRows() {}
  deleteRow(i: number) {
    this.rows.splice(i - 1, 1);
  }
  getDataRange() {
    return this.getRange(1, 1, Math.max(1, this.getLastRow()), Math.max(1, this.getLastColumn()));
  }
  getRange(row: number, col: number, numRows = 1, numCols = 1) {
    const sheet = this;
    const range = {
      getValues: () => {
        const out: any[][] = [];
        for (let r = 0; r < numRows; r++) {
          const src = sheet.rows[row - 1 + r] || [];
          const line: any[] = [];
          for (let c = 0; c < numCols; c++) {
            const v = src[col - 1 + c];
            line.push(v === undefined ? "" : v);
          }
          out.push(line);
        }
        return out;
      },
      setValues: (vals: any[][]) => {
        sheet.ops.push({ kind: "setValues", row, col, numRows: vals.length, numCols: vals[0]?.length ?? 0 });
        vals.forEach((v, r) => {
          const idx = row - 1 + r;
          while (sheet.rows.length <= idx) sheet.rows.push([]);
          v.forEach((cell, c) => {
            sheet.rows[idx]![col - 1 + c] = cell;
          });
        });
        return range;
      },
      setValue: (v: any) => {
        sheet.ops.push({ kind: "setValue", row, col, numRows: 1, numCols: 1 });
        while (sheet.rows.length < row) sheet.rows.push([]);
        sheet.rows[row - 1]![col - 1] = v;
        return range;
      },
      setNumberFormat: (fmt: string) => {
        sheet.ops.push({ kind: "setNumberFormat", row, col, numRows, numCols, fmt });
        return range;
      },
      setFontWeight: () => range,
      setDataValidation: () => range,
    };
    return range;
  }
}

class FakeSpreadsheet {
  sheets = new Map<string, FakeSheet>();
  constructor(initial: Record<string, any[][]> = {}) {
    for (const [name, rows] of Object.entries(initial)) this.sheets.set(name, new FakeSheet(name, rows));
  }
  getSheetByName(name: string) {
    return this.sheets.get(name) || null;
  }
  insertSheet(name: string) {
    const s = new FakeSheet(name);
    this.sheets.set(name, s);
    return s;
  }
  getId() {
    return "1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8";
  }
  getName() {
    return "Writing Style & Tone Reference Index";
  }
  getUrl() {
    return "https://docs.google.com/spreadsheets/d/" + this.getId() + "/edit";
  }
  sheet(name: string): FakeSheet {
    const s = this.sheets.get(name);
    if (!s) throw new Error("missing sheet " + name);
    return s;
  }
}

/** Seeds a spreadsheet with the tabs the live workbook already has (header rows only). */
function seededSpreadsheet(contract: Record<string, string[]>) {
  return new FakeSpreadsheet({
    "Master Index": [["Writing Style & Tone Reference Index"], [...contract.MASTER_INDEX!]],
    "Review_Queue": [[...contract.REVIEW_QUEUE!]],
    "Rejected Files": [[...contract.REJECTED_LOG!]],
    "Taxonomy_Proposals": [[...contract.TAXONOMY_PROPOSALS!]],
    "System_Config": [
      ["Setting Key", "Value", "Description"],
      ["EXCLUDED_FOLDER_IDS", "EXCLUDED_FOLDER_00000000000000", ""],
      ["EXCLUDED_TITLE_KEYWORDS", "receipt,invoice", ""],
      ["CONFIDENCE_THRESHOLD", "0.9", ""],
      ["GEMINI_MODEL_LADDER", "gemini-test-flash", ""],
      ["RATE_LIMIT_DELAY_MS", "1", ""],
    ],
    "Evals_Log": [["Timestamp", "Doc Title", "Doc ID", "AI Suggested", "Human Final", "Action Type"]],
    "Audiences": [["Term", "Description", "Example"]],
    "Topics": [["Term", "Description"]],
    "Styles": [["Term", "Description"]],
    "Tones": [["Term", "Description"]],
  });
}

// ---------------------------------------------------------------------------
// Drive fakes
// ---------------------------------------------------------------------------

interface FakeFileSpec {
  id: string;
  name: string;
  owner?: string;
  mime?: string;
  text?: string;
  description?: string;
  parentId?: string;
  editors?: number;
}

function iterator<T>(items: T[]) {
  let i = 0;
  return { hasNext: () => i < items.length, next: () => items[i++]! };
}

function makeFile(spec: FakeFileSpec) {
  let description = spec.description || "";
  return {
    getId: () => spec.id,
    getName: () => spec.name,
    getUrl: () => `https://docs.google.com/document/d/${spec.id}/edit`,
    getOwner: () => ({ getEmail: () => spec.owner || OWNER }),
    getParents: () => iterator([{ getId: () => spec.parentId || "PARENT_FOLDER_0000000000000" }]),
    getMimeType: () => spec.mime || "text/plain",
    getDescription: () => description,
    setDescription: (d: string) => {
      description = d;
    },
    getEditors: () => new Array(spec.editors || 0).fill({ getEmail: () => "collaborator@example.com" }),
    getDateCreated: () => new Date("2024-03-01T00:00:00Z"),
    getBlob: () => ({ getDataAsString: () => spec.text || "" }),
  };
}

function words(n: number, word = "prose") {
  return new Array(n).fill(word).join(" ");
}

function classification(overrides: Record<string, any> = {}) {
  return {
    isAiGenerated: false,
    rejectionReason: "",
    hasAmbiguity: false,
    audience: "TTRPG Game Masters",
    topic: "Campaign Architecture",
    style: "Analytical & Structured",
    tone: "Encouraging & Direct",
    exemplaryQuote: "Every encounter must test a choice.",
    strategicNotes: "Shows the voice.",
    confidenceScore: 0.97,
    ...overrides,
  };
}

/** Gemini endpoint fake: answers per document title, or with an HTTP error status. */
function geminiFake(byTitle: Record<string, any>, calls: string[] = []) {
  return {
    fetch: (_url: string, opts: any) => {
      const body = JSON.parse(opts.payload);
      const text: string = body.contents?.[0]?.parts?.[0]?.text || "";
      const title = (text.match(/^Document Title: (.*)$/m) || [])[1] || "";
      calls.push(title);
      const answer = byTitle[title];
      if (answer && typeof answer.status === "number") {
        return { getResponseCode: () => answer.status, getContentText: () => answer.body || "" };
      }
      return {
        getResponseCode: () => 200,
        getContentText: () =>
          JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer || classification()) }] } }] }),
      };
    },
  };
}

interface LoadOptions {
  ss?: FakeSpreadsheet;
  files?: ReturnType<typeof makeFile>[];
  historicalFiles?: ReturnType<typeof makeFile>[];
  props?: Record<string, string>;
  mocks?: Record<string, any>;
}

function loadWritingStyle(opts: LoadOptions = {}) {
  const logs: string[] = [];
  const props: Record<string, string> = {
    GEMINI_API_KEY: "fake_key",
    GEMINI_MODEL_LADDER: "gemini-test-flash",
    SHEET_REMEDIATED_V2_2: "true",
    ...(opts.props || {}),
  };
  const cache: Record<string, string> = {};
  const triggers: { handler: string; afterMs?: number; deleted?: boolean }[] = [];
  const files = opts.files || [];
  const historical = opts.historicalFiles || [];
  const searchQueries: string[] = [];

  const validationBuilder: any = {
    requireValueInList: () => validationBuilder,
    setAllowInvalid: () => validationBuilder,
    build: () => ({}),
  };

  const context: Record<string, any> = {
    Logger: { log: (m: string) => logs.push(String(m)) },
    Utilities: {
      formatDate: (d: Date, _tz: string, fmt: string) =>
        fmt === "yyyy" ? d.toISOString().slice(0, 4) : d.toISOString().slice(0, 10),
      sleep: () => {},
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k: string) => cache[k] ?? null,
        put: (k: string, v: string) => {
          cache[k] = v;
        },
        remove: (k: string) => {
          delete cache[k];
        },
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k: string) => (k in props ? props[k] : null),
        setProperty: (k: string, v: string) => {
          props[k] = String(v);
        },
        deleteProperty: (k: string) => {
          delete props[k];
        },
        getProperties: () => ({ ...props }),
      }),
    },
    Session: {
      getScriptTimeZone: () => "UTC",
      getActiveUser: () => ({ getEmail: () => OWNER }),
      getEffectiveUser: () => ({ getEmail: () => OWNER }),
    },
    MimeType: {
      GOOGLE_DOCS: "application/vnd.google-apps.document",
      GOOGLE_SLIDES: "application/vnd.google-apps.presentation",
    },
    SpreadsheetApp: {
      openById: () => opts.ss,
      newDataValidation: () => validationBuilder,
      flush: () => {},
    },
    DriveApp: {
      searchFiles: (q: string) => {
        searchQueries.push(q);
        return iterator(q.includes("modifiedDate >") ? files : historical);
      },
      getRootFolder: () => ({ getId: () => "ROOT_FOLDER_ID_000000000000" }),
      getFileById: (id: string) => files.concat(historical).find((f) => f.getId() === id),
    },
    ScriptApp: {
      getProjectTriggers: () =>
        triggers
          .filter((t) => !t.deleted)
          .map((t) => ({ getHandlerFunction: () => t.handler, _t: t })),
      deleteTrigger: (t: any) => {
        t._t.deleted = true;
      },
      newTrigger: (handler: string) => {
        const entry: { handler: string; afterMs?: number } = { handler };
        const builder: any = {
          timeBased: () => builder,
          after: (ms: number) => {
            entry.afterMs = ms;
            return builder;
          },
          everyDays: () => builder,
          atHour: () => builder,
          onWeekDay: () => builder,
          onMonthDay: () => builder,
          create: () => {
            triggers.push(entry);
            return entry;
          },
        };
        return builder;
      },
      WeekDay: { MONDAY: "MONDAY" },
    },
    Tasks: {
      newTask: () => ({}),
      Tasks: { list: () => ({ items: [] }), insert: () => ({}) },
      Tasklists: { list: () => ({ items: [] }) },
    },
    UrlFetchApp: geminiFake({}),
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
    String,
    Number,
    Boolean,
    Array,
    Object,
    Error,
    ReferenceError,
    ...(opts.mocks || {}),
  };
  vm.createContext(context);
  for (const src of coreSources) vm.runInContext(src, context);
  vm.runInContext(codeSource, context);
  return { context, logs, props, triggers, searchQueries };
}

/** Reads the column contract that Code.gs declares (vm `const` bindings are not context properties). */
function readContract(context: Record<string, any>): Record<string, string[]> {
  return JSON.parse(vm.runInContext("JSON.stringify(SHEET_COLUMNS)", context));
}

function col(contract: Record<string, string[]>, tab: string, header: string) {
  const idx = contract[tab]!.indexOf(header);
  if (idx === -1) throw new Error(`${tab} has no column "${header}"`);
  return idx + 1;
}

function dataRows(ss: FakeSpreadsheet, name: string, headerRows: number) {
  return ss.sheet(name).rows.slice(headerRows);
}

// ---------------------------------------------------------------------------
// #8 Baseline: schema contract & regression coverage
// ---------------------------------------------------------------------------

describe("Writing Style Index — schema contract", () => {
  test("SHEET_COLUMNS declares Master Index (9), Review_Queue (12), Rejected Files (11), Taxonomy_Proposals (4)", () => {
    const { context } = loadWritingStyle();
    const contract = readContract(context);
    expect(contract.MASTER_INDEX).toEqual([
      "Document Title", "Year/Date", "Target Audience", "Primary Topic", "Style Characteristics",
      "Tone Markers", "Key Excerpts / Quotes", "Source URL", "Strategic Notes",
    ]);
    expect(contract.REVIEW_QUEUE).toEqual([
      "Document Title", "File URL", "File ID", "Year/Date", "AI Suggested Target Audience",
      "AI Suggested Primary Topic", "AI Suggested Style Characteristics", "AI Suggested Tone Markers",
      "AI Suggested Key Quotes", "AI Suggested Strategic Notes", "AI Confidence", "Review Status",
    ]);
    expect(contract.REJECTED_LOG).toEqual([
      "File Title", "Date Assessed", "Author / Generator", "Rejection Category", "Target Audience",
      "Primary Topic", "Style Characteristics", "Tone Markers", "Detailed Rejection Reason",
      "File ID / URL", "Notes",
    ]);
    expect(contract.TAXONOMY_PROPOSALS).toEqual(["Category", "Proposed Consolidated Term", "Terms to Merge", "Status"]);
    for (const cols of Object.values(contract)) expect(new Set(cols).size).toBe(cols.length);
  });

  test("ensureAuxiliaryTabsExist writes the contract headers when Review_Queue and Taxonomy_Proposals are absent", () => {
    const ss = new FakeSpreadsheet();
    const { context } = loadWritingStyle({ ss });
    const contract = readContract(context);
    context.ensureAuxiliaryTabsExist(ss, vm.runInContext("DEFAULT_CONFIG", context));
    expect(ss.sheet("Review_Queue").rows[0]).toEqual(contract.REVIEW_QUEUE!);
    expect(ss.sheet("Taxonomy_Proposals").rows[0]).toEqual(contract.TAXONOMY_PROPOSALS!);
  });

  test("hard-coded 1-based column indexes agree with the contract headers", () => {
    const { context } = loadWritingStyle();
    const contract = readContract(context);
    const src = codeSource;

    // getIndexedFileIds reads the ID/URL column of each tab
    expect(src).toContain(`{ name: config.SHEETS.MASTER_INDEX, col: ${col(contract, "MASTER_INDEX", "Source URL")} }`);
    expect(src).toContain(`{ name: config.SHEETS.REVIEW_QUEUE, col: ${col(contract, "REVIEW_QUEUE", "File ID")} }`);
    expect(src).toContain(`{ name: config.SHEETS.REJECTED_LOG, col: ${col(contract, "REJECTED_LOG", "File ID / URL")} }`);
    // Review Status data validation + status writes
    const statusCol = col(contract, "REVIEW_QUEUE", "Review Status");
    expect(src).toContain(`queueSheet.getRange(2, ${statusCol}, 999, 1).setDataValidation(statusRule)`);
    expect(src).toContain(`reviewSheet.getRange(i + 1, ${statusCol}).setValue('INDEXED')`);
    expect(src).toContain(`reviewSheet.getRange(i + 1, ${statusCol}).setValue('REJECTED_ARCHIVED')`);
    // Taxonomy_Proposals Status column
    const proposalStatus = col(contract, "TAXONOMY_PROPOSALS", "Status");
    expect(src).toContain(`proposalsSheet.getRange(2, ${proposalStatus}, 999, 1).setDataValidation(proposalRule)`);
    expect(src).toContain(`proposalsSheet.getRange(i + 1, ${proposalStatus}).setValue('CONSOLIDATED')`);
    // Rejected Files Notes column carries the [FolderID:...] marker used by auto-discovery
    expect(src).toContain(`rejectedSheet.getRange(2, ${col(contract, "REJECTED_LOG", "Notes")}, rejectedSheet.getLastRow() - 1, 1)`);
    // Taxonomy merge rewrites the Master Index taxonomy columns
    expect(src).toContain(`[config.SHEETS.AUDIENCES]: ${col(contract, "MASTER_INDEX", "Target Audience")}`);
    expect(src).toContain(`[config.SHEETS.TOPICS]: ${col(contract, "MASTER_INDEX", "Primary Topic")}`);
    expect(src).toContain(`[config.SHEETS.STYLES]: ${col(contract, "MASTER_INDEX", "Style Characteristics")}`);
    expect(src).toContain(`[config.SHEETS.TONES]: ${col(contract, "MASTER_INDEX", "Tone Markers")}`);
  });

  test("getIndexedFileIds and autoDiscoverExclusion read the contract columns at runtime", () => {
    const ss0 = new FakeSpreadsheet();
    const { context } = loadWritingStyle({ ss: ss0 });
    const contract = readContract(context);
    const ss = seededSpreadsheet(contract);
    const masterRow = new Array(9).fill("");
    masterRow[col(contract, "MASTER_INDEX", "Source URL") - 1] = "https://docs.google.com/document/d/MASTER_ID_000000000000000000000/edit";
    ss.sheet("Master Index").appendRow(masterRow);
    const queueRow = new Array(12).fill("");
    queueRow[col(contract, "REVIEW_QUEUE", "File ID") - 1] = "QUEUE_ID_0000000000000000000000";
    ss.sheet("Review_Queue").appendRow(queueRow);
    const rejectedRow = new Array(11).fill("");
    rejectedRow[col(contract, "REJECTED_LOG", "File ID / URL") - 1] = "https://drive.google.com/file/d/REJECT_ID_00000000000000000000/view";
    rejectedRow[col(contract, "REJECTED_LOG", "Notes") - 1] = "Excluded [FolderID:FOLDER_A]";
    ss.sheet("Rejected Files").appendRow(rejectedRow);
    ss.sheet("Rejected Files").appendRow([...rejectedRow]);

    const ids: Set<string> = context.getIndexedFileIds(ss);
    expect(ids.has("MASTER_ID_000000000000000000000")).toBe(true);
    expect(ids.has("QUEUE_ID_0000000000000000000000")).toBe(true);
    expect(ids.has("REJECT_ID_00000000000000000000")).toBe(true);

    // 2 rejections on sheet + 1 pending => FOLDER_A crosses the >= 3 threshold
    context.autoDiscoverExclusion(ss, "FOLDER_A", [rejectedRow]);
    const cfg = ss.sheet("System_Config").rows.find((r) => r[0] === "EXCLUDED_FOLDER_IDS")!;
    expect(String(cfg[1]).split(",")).toContain("FOLDER_A");
  });
});

describe("Writing Style Index — scanAndIndexWritingSamples routing regression", () => {
  function runScan(extraFiles: FakeFileSpec[] = [], byTitle: Record<string, any> = {}) {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const specs: FakeFileSpec[] = [
      { id: "NONOWNER_00000000000000000000000", name: "Partner Plan", owner: "partner@example.com", text: words(200) },
      { id: "EXCLUDED_TITLE_000000000000000000", name: "Receipt March", text: words(200) },
      { id: "AI_DESC_0000000000000000000000000", name: "Tagged Spec", description: '{"schema_v":1,"author_type":"ai_generated"}', text: words(200) },
      { id: "AI_MARKER_000000000000000000000000", name: "Marked Spec", text: words(200) + "\nspark-provenance: ai_generated" },
      { id: "SHORT_000000000000000000000000000", name: "Short Note", text: words(20) },
      { id: "GEMINI_AI_000000000000000000000000", name: "Deep Research Paper", text: words(200) },
      { id: "AUTO_INDEX_00000000000000000000000", name: "Campaign Essay", text: words(200) },
      { id: "QUEUED_LOW_CONF_000000000000000000", name: "Borderline Essay", text: words(200) },
      { id: "QUEUED_EDITORS_000000000000000000", name: "Shared Essay", editors: 2, text: words(200) },
      ...extraFiles,
    ];
    const answers: Record<string, any> = {
      "Deep Research Paper": classification({ isAiGenerated: true, rejectionReason: "LLM whitepaper" }),
      "Campaign Essay": classification(),
      "Borderline Essay": classification({ confidenceScore: 0.5, hasAmbiguity: true }),
      "Shared Essay": classification(),
      ...byTitle,
    };
    const calls: string[] = [];
    const loaded = loadWritingStyle({
      ss,
      files: specs.map(makeFile),
      mocks: { UrlFetchApp: geminiFake(answers, calls) },
    });
    loaded.context.scanAndIndexWritingSamples();
    return { ...loaded, ss, contract, calls };
  }

  test("every route writes rows that match the column contract width", () => {
    const { ss, contract, calls } = runScan();
    const master = dataRows(ss, "Master Index", 2);
    const queue = dataRows(ss, "Review_Queue", 1);
    const rejected = dataRows(ss, "Rejected Files", 1);

    expect(master.length).toBe(1);
    expect(queue.length).toBe(2);
    expect(rejected.length).toBe(6);
    for (const r of master) expect(r.length).toBe(contract.MASTER_INDEX!.length);
    for (const r of queue) expect(r.length).toBe(contract.REVIEW_QUEUE!.length);
    for (const r of rejected) expect(r.length).toBe(contract.REJECTED_LOG!.length);

    // Zero-token gates never reach Gemini
    expect(calls.sort()).toEqual(["Borderline Essay", "Campaign Essay", "Deep Research Paper", "Shared Essay"]);
  });

  test("rows carry values in the columns their headers name", () => {
    const { ss, contract } = runScan();
    const master = dataRows(ss, "Master Index", 2)[0]!;
    expect(master[col(contract, "MASTER_INDEX", "Document Title") - 1]).toBe("Campaign Essay");
    expect(master[col(contract, "MASTER_INDEX", "Year/Date") - 1]).toBe("2024");
    expect(master[col(contract, "MASTER_INDEX", "Target Audience") - 1]).toBe("TTRPG Game Masters");
    expect(master[col(contract, "MASTER_INDEX", "Source URL") - 1]).toContain("AUTO_INDEX_00000000000000000000000");

    const queue = dataRows(ss, "Review_Queue", 1);
    const borderline = queue.find((r) => r[0] === "Borderline Essay")!;
    expect(borderline[col(contract, "REVIEW_QUEUE", "File ID") - 1]).toBe("QUEUED_LOW_CONF_000000000000000000");
    expect(borderline[col(contract, "REVIEW_QUEUE", "AI Confidence") - 1]).toBe(0.5);
    expect(borderline[col(contract, "REVIEW_QUEUE", "Review Status") - 1]).toBe("PENDING_REVIEW");

    const rejected = dataRows(ss, "Rejected Files", 1);
    const byTitle = (t: string) => rejected.find((r) => r[0] === t)!;
    const category = col(contract, "REJECTED_LOG", "Rejection Category") - 1;
    expect(byTitle("Partner Plan")[category]).toBe("Non-Wryen Author / Shared Document");
    expect(byTitle("Receipt March")[category]).toBe("Zero-Token Gatekeeper Filter");
    expect(byTitle("Tagged Spec")[category]).toBe("AI-Generated / GenAI Artifact");
    expect(byTitle("Marked Spec")[category]).toBe("AI-Generated / GenAI Artifact");
    expect(byTitle("Short Note")[category]).toBe("Below Minimum Length / Non-Substantive");
    expect(byTitle("Deep Research Paper")[category]).toBe("AI-Generated / GenAI Artifact");
    for (const r of rejected) {
      expect(String(r[col(contract, "REJECTED_LOG", "File ID / URL") - 1])).toMatch(/^https:\/\//);
      expect(String(r[col(contract, "REJECTED_LOG", "Notes") - 1])).toMatch(/\[FolderID:[^\]]+\]/);
    }
  });

  test("a second run does not re-process files already present in any tab", () => {
    const first = runScan();
    const calls: string[] = [];
    const again = loadWritingStyle({
      ss: first.ss,
      files: [
        { id: "AUTO_INDEX_00000000000000000000000", name: "Campaign Essay", text: words(200) },
        { id: "QUEUED_LOW_CONF_000000000000000000", name: "Borderline Essay", text: words(200) },
        { id: "SHORT_000000000000000000000000000", name: "Short Note", text: words(20) },
      ].map(makeFile),
      mocks: { UrlFetchApp: geminiFake({}, calls) },
    });
    again.context.scanAndIndexWritingSamples();
    expect(calls).toEqual([]);
    expect(dataRows(first.ss, "Master Index", 2).length).toBe(1);
    expect(dataRows(first.ss, "Rejected Files", 1).length).toBe(6);
  });

  test("syncApprovedReviewsFromQueue promotes an APPROVED queue row as a contract-width Master Index row", () => {
    const { ss, contract } = runScan();
    const queue = ss.sheet("Review_Queue");
    const statusIdx = col(contract, "REVIEW_QUEUE", "Review Status") - 1;
    const rowIdx = queue.rows.findIndex((r) => r[0] === "Borderline Essay");
    queue.rows[rowIdx]![statusIdx] = "APPROVED";
    const loaded = loadWritingStyle({ ss, files: [makeFile({ id: "QUEUED_LOW_CONF_000000000000000000", name: "Borderline Essay" })] });
    loaded.context.syncApprovedReviewsFromQueue();
    const master = dataRows(ss, "Master Index", 2);
    expect(master.length).toBe(2);
    expect(master[1]!.length).toBe(contract.MASTER_INDEX!.length);
    expect(master[1]![col(contract, "MASTER_INDEX", "Document Title") - 1]).toBe("Borderline Essay");
    expect(queue.rows[rowIdx]![statusIdx]).toBe("INDEXED");
  });
});

describe("Writing Style Index — manifest & read-only service probes", () => {
  test("appsscript.json declares every Advanced Service and scope that Code.gs uses", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(projectDir, "appsscript.json"), "utf-8"));
    const services: Array<{ userSymbol: string; serviceId: string; version: string }> =
      manifest.dependencies?.enabledAdvancedServices || [];
    const scopes: string[] = manifest.oauthScopes || [];
    const has = (sym: string, id: string, ver: string) =>
      services.some((s) => s.userSymbol === sym && s.serviceId === id && s.version === ver);

    expect(manifest.runtimeVersion).toBe("V8");
    expect(manifest.dependencies?.libraries?.some((l: any) => l.userSymbol === "SparkCore")).toBe(true);

    if (/\bDrive\.(Files|Revisions|Comments|Replies)\b/.test(codeSource)) {
      expect(has("Drive", "drive", "v3")).toBe(true);
      expect(scopes).toContain("https://www.googleapis.com/auth/drive");
    }
    if (/\bTasks\.(Tasks|Tasklists|newTask)\b/.test(codeSource)) {
      expect(has("Tasks", "tasks", "v1")).toBe(true);
      expect(scopes).toContain("https://www.googleapis.com/auth/tasks");
    }
    if (/\bGmail\.Users\b/.test(codeSource)) {
      expect(has("Gmail", "gmail", "v1")).toBe(true);
      expect(scopes).toContain("https://www.googleapis.com/auth/gmail.readonly");
    }
    // Gmail access stays read-only: no full-mailbox scope and no GmailApp calls (GmailApp needs mail.google.com).
    expect(scopes).not.toContain("https://mail.google.com/");
    expect(scopes.filter((s) => s.includes("/auth/gmail.") && !s.endsWith("gmail.readonly"))).toEqual([]);
    expect(codeSource).not.toMatch(/\bGmailApp\./);
    if (/\bDocumentApp\.openById\b/.test(codeSource)) {
      expect(scopes.some((s) => s.startsWith("https://www.googleapis.com/auth/documents"))).toBe(true);
    }
    if (/\bSlidesApp\.openById\b/.test(codeSource)) {
      expect(scopes.some((s) => s.startsWith("https://www.googleapis.com/auth/presentations"))).toBe(true);
    }
  });

  test("probeReadOnlyServiceAccess calls only read methods on Drive.Revisions, Drive.Comments, and Gmail.Users.Messages", () => {
    const reads: string[] = [];
    const forbid = (name: string) => () => {
      throw new Error("write attempted: " + name);
    };
    const Drive = {
      Revisions: {
        list: (fileId: string, opts: any) => {
          reads.push(`Revisions.list:${fileId}:${opts.pageSize}`);
          return { revisions: [{ id: "r1" }] };
        },
        update: forbid("Revisions.update"),
        delete: forbid("Revisions.delete"),
      },
      Comments: {
        list: (fileId: string, opts: any) => {
          reads.push(`Comments.list:${fileId}:${opts.pageSize}:${opts.fields}`);
          return { comments: [] };
        },
        create: forbid("Comments.create"),
        update: forbid("Comments.update"),
        delete: forbid("Comments.delete"),
      },
    };
    const Gmail = {
      Users: {
        Messages: {
          list: (userId: string, opts: any) => {
            reads.push(`Gmail.Users.Messages.list:${userId}:${opts.q}:${opts.maxResults}:${opts.fields}`);
            return { messages: [{ id: "m1" }] };
          },
          send: forbid("Gmail.Users.Messages.send"),
          modify: forbid("Gmail.Users.Messages.modify"),
          trash: forbid("Gmail.Users.Messages.trash"),
        },
        Drafts: { create: forbid("Gmail.Users.Drafts.create") },
      },
    };
    const { context, logs } = loadWritingStyle({ mocks: { Drive, Gmail } });
    const results = context.probeReadOnlyServiceAccess("FILE_ID_0000000000000000000000");
    expect(JSON.parse(JSON.stringify(results))).toEqual({
      "Drive.Revisions.list": true,
      "Drive.Comments.list": true,
      "Gmail.Users.Messages.list": true,
    });
    expect(reads).toEqual([
      "Revisions.list:FILE_ID_0000000000000000000000:1",
      "Comments.list:FILE_ID_0000000000000000000000:1:comments(id)",
      "Gmail.Users.Messages.list:me:in:sent:1:messages(id)",
    ]);
    expect(logs.filter((l) => l.startsWith("[PASS]")).length).toBe(3);
  });

  test("probeReadOnlyServiceAccess reports each missing service without stopping the others", () => {
    const { context, logs } = loadWritingStyle({ mocks: {} });
    const results = JSON.parse(JSON.stringify(context.probeReadOnlyServiceAccess("FILE_ID")));
    expect(results).toEqual({
      "Drive.Revisions.list": false,
      "Drive.Comments.list": false,
      "Gmail.Users.Messages.list": false,
    });
    expect(logs.some((l) => l.includes("[FAIL] Drive.Revisions.list") && l.includes("Drive Advanced Service (v3) is not enabled"))).toBe(true);
    expect(
      logs.some((l) => l.includes("[FAIL] Gmail.Users.Messages.list") && l.includes("Gmail Advanced Service (v1) is not enabled")),
    ).toBe(true);
  });

  test("probeReadOnlyServiceAccess reports a Gmail permission error from the read-only call", () => {
    const Gmail = {
      Users: {
        Messages: {
          list: () => {
            throw new Error("Request had insufficient authentication scopes.");
          },
        },
      },
    };
    const { context, logs } = loadWritingStyle({ mocks: { Gmail } });
    const results = JSON.parse(JSON.stringify(context.probeReadOnlyServiceAccess("FILE_ID")));
    expect(results["Gmail.Users.Messages.list"]).toBe(false);
    expect(logs.some((l) => l.includes("[FAIL] Gmail.Users.Messages.list") && l.includes("insufficient authentication scopes"))).toBe(true);
  });

  test("testDryRun runs the read-only probes even when an earlier check fails", () => {
    const reads: string[] = [];
    const Drive = {
      Revisions: { list: () => (reads.push("rev"), { revisions: [] }) },
      Comments: { list: () => (reads.push("com"), { comments: [] }) },
    };
    const Gmail = { Users: { Messages: { list: () => (reads.push("gmail"), { messages: [] }) } } };
    const { context, logs } = loadWritingStyle({
      mocks: {
        Drive,
        Gmail,
        SpreadsheetApp: {
          openById: () => {
            throw new Error("spreadsheet unavailable");
          },
        },
      },
    });
    context.testDryRun();
    expect(logs.some((l) => l.startsWith("[FAIL] Dry run error"))).toBe(true);
    expect(reads).toEqual(["rev", "com", "gmail"]);
    expect(logs[logs.length - 1]).toBe("--- DRY RUN COMPLETE ---");
  });
});
