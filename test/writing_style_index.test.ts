import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import {
  createCacheServiceMock,
  createGeminiCandidateResponse,
  createHttpResponse,
  createLoggerMock,
  createPropertiesServiceMock,
  createSessionMock,
  createUrlFetchAppMock,
  createUtilitiesMock,
} from "./helpers/gas_mocks";

/**
 * Writing Style Index regression suite.
 *
 * Loads SparkCore + projects/writing-style-index/Code.js into one vm context (as the GAS runtime does
 * with the SparkCore library linked) and drives the pipeline against in-memory fakes of SpreadsheetApp,
 * DriveApp, and the Gemini endpoint. Nothing here touches a live Google service.
 */

const repoRoot = path.join(import.meta.dir, "..");
const projectDir = path.join(repoRoot, "projects", "writing-style-index");
const coreDir = path.join(repoRoot, "core", "src");
const coreFiles = ["GeminiFleet.js", "DriveMetadata.js", "DriveUtils.js", "SheetKit.js", "Harness.js", "SparkCore.js"];
const coreSources = coreFiles.map((f) => fs.readFileSync(path.join(coreDir, f), "utf-8"));
const codeSource = fs.readFileSync(path.join(projectDir, "Code.js"), "utf-8");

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
  getRangeList(a1List: string[]) {
    const sheet = this;
    return {
      setValue: (v: any) => {
        a1List.forEach((a1) => {
          const m = /^([A-Z]+)(\d+)$/i.exec(a1);
          if (!m) throw new Error(`Invalid A1 reference in getRangeList: ${a1}`);
          const colStr = m[1]!.toUpperCase();
          let colIdx = 0;
          for (let i = 0; i < colStr.length; i++) {
            colIdx = colIdx * 26 + (colStr.charCodeAt(i) - 64);
          }
          const rowIdx = Number(m[2]);
          sheet.getRange(rowIdx, colIdx, 1, 1).setValue(v);
        });
      },
    };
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

/** DriveApp-style FileIterator; continuation tokens encode the position so a later "execution" can resume. */
function iterator<T>(items: T[], start = 0, tag = "ITER") {
  let i = start;
  return {
    hasNext: () => i < items.length,
    next: () => items[i++]!,
    getContinuationToken: () => `${tag}:${i}`,
  };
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
  return createUrlFetchAppMock((_url: string, opts?: Record<string, any>) => {
    const body = JSON.parse(opts?.payload);
    const text: string = body.contents?.[0]?.parts?.[0]?.text || "";
    const title = (text.match(/^Document Title: (.*)$/m) || [])[1] || "";
    calls.push(title);
    const answer = byTitle[title];
    if (answer && typeof answer.status === "number") {
      return createHttpResponse(answer.status, answer.body || "");
    }
    return createGeminiCandidateResponse(answer || classification());
  });
}

type TriggerEntry = { handler: string; afterMs?: number; deleted?: boolean };

interface LoadOptions {
  ss?: FakeSpreadsheet;
  files?: ReturnType<typeof makeFile>[];
  historicalFiles?: ReturnType<typeof makeFile>[];
  props?: Record<string, string>;
  triggers?: TriggerEntry[];
  withCore?: boolean;
  mocks?: Record<string, any>;
}

function loadWritingStyle(opts: LoadOptions = {}) {
  const logger = createLoggerMock();
  const propertiesService = createPropertiesServiceMock({
    GEMINI_API_KEY: "fake_key",
    GEMINI_MODEL_LADDER: "gemini-test-flash",
    SHEET_REMEDIATED_V2_2: "true",
    // These tests cover full extraction; test/decision_prescreen.test.ts covers the Rule 1 pre-screen.
    RULE1_DECISIONS_PRESCREEN: "off",
    ...(opts.props || {}),
  });
  const cacheService = createCacheServiceMock();
  const triggers: TriggerEntry[] = opts.triggers || [];
  const files = opts.files || [];
  const historical = opts.historicalFiles || [];
  const searchQueries: string[] = [];

  const validationBuilder: any = {
    requireValueInList: () => validationBuilder,
    setAllowInvalid: () => validationBuilder,
    build: () => ({}),
  };

  const context: Record<string, any> = {
    Logger: logger,
    Utilities: createUtilitiesMock(),
    CacheService: cacheService,
    PropertiesService: propertiesService,
    Session: createSessionMock({ timeZone: "UTC", email: OWNER }),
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
        return q.includes("modifiedDate >") ? iterator(files, 0, "DELTA") : iterator(historical, 0, "HIST");
      },
      continueFileIterator: (token: string) => {
        const m = /^HIST:(\d+)$/.exec(token);
        if (!m) throw new Error("Invalid argument: token");
        return iterator(historical, Number(m[1]), "HIST");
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
  if (opts.withCore !== false) for (const src of coreSources) vm.runInContext(src, context);
  vm.runInContext(codeSource, context);
  return { context, logs: logger.logs, props: propertiesService.store, triggers, searchQueries };
}

/** Reads the column contract that Code.js declares (vm `const` bindings are not context properties). */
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
  test("SHEET_COLUMNS declares Master Index (10), Review_Queue (13), Rejected Files (11), Taxonomy_Proposals (4)", () => {
    const { context } = loadWritingStyle();
    const contract = readContract(context);
    expect(contract.MASTER_INDEX).toEqual([
      "Document Title", "Year/Date", "Target Audience", "Primary Topic", "Style Characteristics",
      "Tone Markers", "Key Excerpts / Quotes", "Source URL", "Strategic Notes", "Modality",
    ]);
    expect(contract.REVIEW_QUEUE).toEqual([
      "Document Title", "File URL", "File ID", "Year/Date", "AI Suggested Target Audience",
      "AI Suggested Primary Topic", "AI Suggested Style Characteristics", "AI Suggested Tone Markers",
      "AI Suggested Key Quotes", "AI Suggested Strategic Notes", "AI Confidence", "Review Status",
      "Modality",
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
    // Review Status data validation + status writes (batched via getRangeList)
    const statusCol = col(contract, "REVIEW_QUEUE", "Review Status");
    const statusColLetter = String.fromCharCode(64 + statusCol);
    expect(src).toContain(`queueSheet.getRange(2, ${statusCol}, 999, 1).setDataValidation(statusRule)`);
    expect(src).toMatch(new RegExp(`\\.push\\('${statusColLetter}' \\+ \\(i \\+ 1\\)\\)`));
    expect(src).toMatch(/reviewSheet\.getRangeList\(\w+\)\.setValue\('INDEXED'\)/);
    expect(src).toMatch(/reviewSheet\.getRangeList\(\w+\)\.setValue\('REJECTED_ARCHIVED'\)/);
    expect(src).not.toMatch(/reviewSheet\.getRange\(i \+ 1,\s*\d+\)\.setValue\(/);
    // Taxonomy_Proposals Status column (batched via getRangeList)
    const proposalStatus = col(contract, "TAXONOMY_PROPOSALS", "Status");
    const proposalStatusLetter = String.fromCharCode(64 + proposalStatus);
    expect(src).toContain(`proposalsSheet.getRange(2, ${proposalStatus}, 999, 1).setDataValidation(proposalRule)`);
    expect(src).toMatch(new RegExp(`\\.push\\('${proposalStatusLetter}' \\+ \\(i \\+ 1\\)\\)`));
    expect(src).toMatch(/proposalsSheet\.getRangeList\(\w+\)\.setValue\('CONSOLIDATED'\)/);
    expect(src).not.toMatch(/proposalsSheet\.getRange\(i \+ 1,\s*\d+\)\.setValue\(/);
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
    const opsBefore = queue.ops.length;
    loaded.context.syncApprovedReviewsFromQueue();
    const master = dataRows(ss, "Master Index", 2);
    expect(master.length).toBe(2);
    expect(master[1]!.length).toBe(contract.MASTER_INDEX!.length);
    expect(master[1]![col(contract, "MASTER_INDEX", "Document Title") - 1]).toBe("Borderline Essay");
    expect(queue.rows[rowIdx]![statusIdx]).toBe("INDEXED");
    expect(queue.ops.slice(opsBefore).filter((o) => o.kind === "setValue").length).toBe(1);
  });
});

describe("Writing Style Index — manifest & read-only service probes", () => {
  test("appsscript.json declares every Advanced Service and scope that Code.js uses", () => {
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

// ---------------------------------------------------------------------------
// #9 Phase 1: multi-tab Docs, Slides tables/notes, plain-text writes, exclusions, continuation
// ---------------------------------------------------------------------------

function textOf(s: string) {
  return { asString: () => s };
}

function docTab(body: string, children: any[] = []) {
  return {
    asDocumentTab: () => ({ getBody: () => ({ getText: () => body }) }),
    getChildTabs: () => children,
  };
}

const PageElementType = { SHAPE: "SHAPE", TABLE: "TABLE", IMAGE: "IMAGE" };

function shapeEl(s: string) {
  return { getPageElementType: () => "SHAPE", asShape: () => ({ getText: () => textOf(s) }) };
}

function tableEl(cells: string[][]) {
  return {
    getPageElementType: () => "TABLE",
    asTable: () => ({
      getNumRows: () => cells.length,
      getNumColumns: () => cells[0]?.length ?? 0,
      getCell: (r: number, c: number) => ({ getText: () => textOf(cells[r]![c]!) }),
    }),
  };
}

function slide(elements: any[], notes: string | null) {
  return {
    getPageElements: () => elements,
    getNotesPage: () => ({ getSpeakerNotesShape: () => (notes === null ? null : { getText: () => textOf(notes) }) }),
  };
}

describe("Writing Style Index — Phase 1 extraction", () => {
  test("extractFileText walks every Docs tab depth-first and skips empty tabs", () => {
    const doc = {
      getTabs: () => [
        docTab("Tab one prose.", [docTab("Child tab prose."), docTab("   ")]),
        docTab("Tab two prose."),
      ],
      getBody: () => ({ getText: () => "FIRST TAB ONLY (legacy getBody)" }),
    };
    const { context } = loadWritingStyle({ mocks: { DocumentApp: { openById: () => doc } } });
    const file = makeFile({ id: "DOC_TABS_0000000000000000000000000", name: "Tabbed", mime: "application/vnd.google-apps.document" });
    expect(context.extractFileText(file, 8000)).toBe("Tab one prose.\n\nChild tab prose.\n\nTab two prose.");
  });

  test("extractFileText falls back to getBody().getText() without the tabs API or when all tabs are empty", () => {
    const legacy = { getBody: () => ({ getText: () => "Legacy body text." }) };
    const emptyTabs = { getTabs: () => [docTab("")], getBody: () => ({ getText: () => "Body fallback." }) };
    const docs: Record<string, any> = { LEGACY: legacy, EMPTY: emptyTabs };
    const { context } = loadWritingStyle({ mocks: { DocumentApp: { openById: (id: string) => docs[id] } } });
    const mime = "application/vnd.google-apps.document";
    expect(context.extractFileText(makeFile({ id: "LEGACY", name: "a", mime }), 8000)).toBe("Legacy body text.");
    expect(context.extractFileText(makeFile({ id: "EMPTY", name: "b", mime }), 8000)).toBe("Body fallback.");
  });

  test("extractFileText reads Slides shapes, table rows, and speaker notes", () => {
    const pres = {
      getSlides: () => [
        slide([shapeEl("Roadmap"), tableEl([["Goal", "Owner"], ["Ship", ""]]), { getPageElementType: () => "IMAGE" }], "Say why it matters."),
        slide([], ""), // empty slide is dropped
        slide([], "Notes only slide."),
      ],
    };
    const { context } = loadWritingStyle({
      mocks: { SlidesApp: { openById: () => pres, PageElementType } },
    });
    const file = makeFile({ id: "SLIDES_000000000000000000000000000", name: "Deck", mime: "application/vnd.google-apps.presentation" });
    expect(context.extractFileText(file, 8000)).toBe(
      "[Slide 1]\nRoadmap\nGoal | Owner\nShip\n[Speaker Notes]: Say why it matters.\n\n[Slide 3]\n\n[Speaker Notes]: Notes only slide."
    );
  });

  test("extractFileText still truncates to maxLength and returns '' on extraction errors", () => {
    const { context, logs } = loadWritingStyle({
      mocks: {
        DocumentApp: {
          openById: (id: string) => {
            if (id === "BROKEN") throw new Error("Document is missing");
            return { getTabs: () => [docTab("x".repeat(50))], getBody: () => ({ getText: () => "" }) };
          },
        },
      },
    });
    const mime = "application/vnd.google-apps.document";
    expect(context.extractFileText(makeFile({ id: "LONG", name: "a", mime }), 10)).toBe("x".repeat(10));
    expect(context.extractFileText(makeFile({ id: "BROKEN", name: "b", mime }), 10)).toBe("");
    expect(logs.some((l) => l.includes("Error extracting text for b"))).toBe(true);
  });
});

describe("Writing Style Index — Phase 1 plain-text writes", () => {
  test("appendRowsInBatch formats the target range as '@' before setValues (SparkCore path)", () => {
    const { context } = loadWritingStyle();
    const sheet = new FakeSheet("Review_Queue", [["header"]]);
    context.appendRowsInBatch(sheet, [["2025", "=SUM(A1)", "1ABCDEF"], ["2026", "-dash", "x"]]);
    expect(sheet.ops.map((o) => o.kind)).toEqual(["setNumberFormat", "setValues"]);
    const [fmt, vals] = sheet.ops;
    expect(fmt!.fmt).toBe("@");
    expect([fmt!.row, fmt!.col, fmt!.numRows, fmt!.numCols]).toEqual([vals!.row, vals!.col, vals!.numRows, vals!.numCols]);
    expect(sheet.rows[1]![0]).toBe("2025");
  });

  test("appendRowsInBatch applies '@' in the no-SparkCore fallback too", () => {
    const { context } = loadWritingStyle({ withCore: false });
    const sheet = new FakeSheet("Rejected Files", [["header"]]);
    context.appendRowsInBatch(sheet, [["a", "b"]]);
    expect(sheet.ops.map((o) => `${o.kind}:${o.row}:${o.fmt ?? ""}`)).toEqual(["setNumberFormat:2:@", "setValues:2:"]);
  });

  test("SheetKit.batchAppendRows formats each chunk when asked and is unchanged by default", () => {
    const { context } = loadWritingStyle();
    const formatted = new FakeSheet("t");
    context.SheetKit.batchAppendRows(formatted, [["a"], ["b"], ["c"]], 2, { numberFormat: "@" });
    expect(formatted.ops.map((o) => `${o.kind}:${o.row}x${o.numRows}`)).toEqual([
      "setNumberFormat:1x2", "setValues:1x2", "setNumberFormat:3x1", "setValues:3x1",
    ]);
    const plain = new FakeSheet("t");
    context.SheetKit.batchAppendRows(plain, [["a"]]);
    expect(plain.ops.map((o) => o.kind)).toEqual(["setValues"]);
  });

  test("scan writes every tab through the plain-text path", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const ss = seededSpreadsheet(readContract(boot.context));
    const { context } = loadWritingStyle({
      ss,
      files: [
        makeFile({ id: "AUTO_INDEX_00000000000000000000000", name: "Campaign Essay", text: words(200) }),
        makeFile({ id: "SHORT_000000000000000000000000000", name: "Short Note", text: words(5) }),
        makeFile({ id: "QUEUED_EDITORS_000000000000000000", name: "Shared Essay", editors: 1, text: words(200) }),
      ],
      mocks: { UrlFetchApp: geminiFake({}) },
    });
    context.scanAndIndexWritingSamples();
    for (const tab of ["Master Index", "Review_Queue", "Rejected Files"]) {
      const kinds = ss.sheet(tab).ops.filter((o) => o.kind !== "setValue").map((o) => o.kind);
      expect(kinds).toEqual(["setNumberFormat", "setValues"]);
    }
  });
});

describe("Writing Style Index — Phase 1 exclusions", () => {
  test("isExcludedTitlePrefix matches style-guide, corpus-sample, and calendar auto-reply prefixes only", () => {
    const { context } = loadWritingStyle();
    const prefixes = vm.runInContext("DEFAULT_CONFIG.EXCLUDED_TITLE_PREFIXES", context);
    const excluded = [
      "Writing Style Guide - Voice Card (2025) V3",
      "2017–2026 Workspace Corpus Sample",
      "2017-2026 Workspace Corpus Sample (copy)",
      "Accepted: Sprint Review @ Tue Mar 4",
      "Declined: 1:1",
      "Tentative: Offsite planning",
      "  accepted: lowercase variant",
    ];
    const kept = ["MCT 2025 Product Roadmap", "Notes - Accepted: proposals", "Voice and tone notes", ""];
    for (const t of excluded) expect(context.isExcludedTitlePrefix(t, prefixes)).toBe(true);
    for (const t of kept) expect(context.isExcludedTitlePrefix(t, prefixes)).toBe(false);
  });

  test("scan rejects excluded titles zero-token with a contract-width row", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const calls: string[] = [];
    const { context } = loadWritingStyle({
      ss,
      files: [
        makeFile({ id: "VOICE_CARD_0000000000000000000000", name: "Writing Style Guide - Voice Card (2025)", text: words(400) }),
        makeFile({ id: "CORPUS_SAMPLE_000000000000000000000", name: "2017–2026 Workspace Corpus Sample", text: words(400) }),
        makeFile({ id: "CAL_REPLY_00000000000000000000000", name: "Accepted: Planning @ Mon", text: words(400) }),
      ],
      mocks: { UrlFetchApp: geminiFake({}, calls) },
    });
    context.scanAndIndexWritingSamples();
    expect(calls).toEqual([]);
    const rejected = dataRows(ss, "Rejected Files", 1);
    expect(rejected.map((r) => r[0])).toEqual([
      "Writing Style Guide - Voice Card (2025)", "2017–2026 Workspace Corpus Sample", "Accepted: Planning @ Mon",
    ]);
    for (const r of rejected) {
      expect(r.length).toBe(contract.REJECTED_LOG!.length);
      expect(r[col(contract, "REJECTED_LOG", "Detailed Rejection Reason") - 1]).toContain("title prefix");
    }
  });
});

describe("Writing Style Index — Phase 1 backfill cursor & continuation", () => {
  function essays(prefix: string, n: number) {
    return Array.from({ length: n }, (_, i) =>
      makeFile({ id: `${prefix}_${String(i).padStart(28, "0")}`, name: `${prefix} Essay ${i}`, text: words(200) })
    );
  }

  function setup() {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    return { ss: seededSpreadsheet(readContract(boot.context)), props: {} as Record<string, string>, triggers: [] as TriggerEntry[] };
  }

  const live = (t: TriggerEntry[]) => t.filter((x) => !x.deleted);

  // A 200 answer with no candidate text is a failure specific to this file's content.
  const NO_CANDIDATE = { status: 200, body: JSON.stringify({ candidates: [{ finishReason: "OTHER" }] }) };

  test("historical backfill saves a cursor, schedules a 1-minute continuation, and resumes from it", () => {
    const { ss, triggers } = setup();
    const historical = essays("HIST", 12);
    const run1 = loadWritingStyle({ ss, historicalFiles: historical, triggers, mocks: { UrlFetchApp: geminiFake({}) } });
    run1.context.scanAndIndexWritingSamples();

    expect(dataRows(ss, "Master Index", 2).length).toBe(10); // BATCH_SIZE
    expect(run1.props.BACKFILL_CONTINUATION_TOKEN).toBe("HIST:10");
    expect(run1.props.BACKFILL_LAST_COMPLETED).toBeUndefined();
    expect(live(triggers)).toEqual([{ handler: "continueBackfillScan", afterMs: 60 * 1000 }]);
    expect(run1.props.LAST_RUN_TIMESTAMP).toBeDefined();

    // Next execution (the continuation trigger) resumes from the saved token instead of re-searching.
    const run2 = loadWritingStyle({
      ss, historicalFiles: historical, triggers, props: { ...run1.props }, mocks: { UrlFetchApp: geminiFake({}) },
    });
    run2.context.continueBackfillScan();
    expect(run2.searchQueries.every((q) => q.includes("modifiedDate >"))).toBe(true);
    expect(dataRows(ss, "Master Index", 2).length).toBe(12);
    expect(run2.props.BACKFILL_CONTINUATION_TOKEN).toBeUndefined();
    expect(run2.props.BACKFILL_LAST_COMPLETED).toBeDefined();
    expect(live(triggers)).toEqual([]);

    // After a full walk, the next daily run starts a fresh walk; already-indexed files cost no Gemini calls.
    const calls: string[] = [];
    const run3 = loadWritingStyle({ ss, historicalFiles: historical, triggers, props: { ...run2.props }, mocks: { UrlFetchApp: geminiFake({}, calls) } });
    run3.context.scanAndIndexWritingSamples();
    expect(run3.searchQueries.length).toBe(2);
    expect(calls).toEqual([]);
    expect(dataRows(ss, "Master Index", 2).length).toBe(12);
    expect(live(triggers)).toEqual([]);
  });

  test("a daily-quota 429 halts the chain without advancing the backfill cursor", () => {
    const { ss, triggers } = setup();
    triggers.push({ handler: "continueBackfillScan", afterMs: 60000 });
    triggers.push({ handler: "scanAndIndexWritingSamples" }); // the daily trigger must survive
    const historical = essays("HIST", 5);
    const quota = { status: 429, body: JSON.stringify({ error: { code: 429, message: "Quota exceeded for quota metric 'GenerateContent requests per day'" } }) };
    const { context, props, logs } = loadWritingStyle({
      ss,
      historicalFiles: historical,
      triggers,
      props: { BACKFILL_CONTINUATION_TOKEN: "HIST:1", LAST_RUN_TIMESTAMP: "2026-12-01T00:00:00.000Z" },
      mocks: { UrlFetchApp: geminiFake({ "HIST Essay 2": quota }) },
    });
    context.scanAndIndexWritingSamples();

    expect(dataRows(ss, "Master Index", 2).map((r) => r[0])).toEqual(["HIST Essay 1"]); // written before the halt
    expect(props.BACKFILL_CONTINUATION_TOKEN).toBe("HIST:1"); // not advanced past the unprocessed file
    expect(live(triggers).map((t) => t.handler)).toEqual(["scanAndIndexWritingSamples"]);
    expect(logs.some((l) => l.startsWith("[HALT] Gemini quota exhausted"))).toBe(true);
  });

  test("a time-budget give-up inside callGeminiAPI is treated as budget expiry, not a quota halt", () => {
    const { ss, triggers } = setup();
    let clock = Date.parse("2026-12-17T12:00:00Z");
    class ClockDate extends Date {
      constructor(...args: any[]) {
        super(...((args.length ? args : [clock]) as [any]));
      }
      static override now() {
        return clock;
      }
    }
    const urlFetchApp = createUrlFetchAppMock((url) => {
      clock += 300000; // first model burns the whole 240s budget, then fails
      expect(url).toContain("model-one");
      return createHttpResponse(500, "Internal error");
    });
    const { context, props, logs } = loadWritingStyle({
      ss,
      historicalFiles: [
        makeFile({ id: "SHORT_000000000000000000000000000", name: "Short Note", text: words(5) }),
        ...essays("HIST", 3),
      ],
      triggers,
      props: { GEMINI_MODEL_LADDER: "model-one,model-two" },
      mocks: { Date: ClockDate, UrlFetchApp: urlFetchApp },
    });
    context.scanAndIndexWritingSamples();
    expect(logs.some((l) => l.startsWith("[HALT] Gemini quota exhausted"))).toBe(false);
    expect(props.BACKFILL_CONTINUATION_TOKEN).toBe("HIST:2");
    expect(live(triggers).map((t) => t.handler)).toEqual(["continueBackfillScan"]);
  });

  test("a quota halt during the delta pass keeps LAST_RUN_TIMESTAMP so unprocessed delta files are retried", () => {
    const { ss, triggers } = setup();
    const quota = { status: 429, body: "Quota exceeded: requests per day" };
    const { context, props } = loadWritingStyle({
      ss,
      files: essays("DELTA", 3),
      historicalFiles: essays("HIST", 3),
      triggers,
      props: { LAST_RUN_TIMESTAMP: "2026-12-01T00:00:00.000Z" },
      mocks: { UrlFetchApp: geminiFake({ "DELTA Essay 1": quota }) },
    });
    context.scanAndIndexWritingSamples();
    expect(props.LAST_RUN_TIMESTAMP).toBe("2026-12-01T00:00:00.000Z");
    expect(props.BACKFILL_CONTINUATION_TOKEN).toBeUndefined(); // historical pass never started
    expect(live(triggers)).toEqual([]);
  });

  test("a delta window larger than one batch is finished by continuation before the window advances", () => {
    const { ss, triggers } = setup();
    const delta = essays("DELTA", 12);
    const run1 = loadWritingStyle({
      ss, files: delta, triggers, props: { LAST_RUN_TIMESTAMP: "2026-12-01T00:00:00.000Z" }, mocks: { UrlFetchApp: geminiFake({}) },
    });
    run1.context.scanAndIndexWritingSamples();
    expect(run1.props.LAST_RUN_TIMESTAMP).toBe("2026-12-01T00:00:00.000Z");
    expect(run1.searchQueries.length).toBe(1); // historical pass waits for the delta pass
    expect(live(triggers).map((t) => t.handler)).toEqual(["continueBackfillScan"]);

    const run2 = loadWritingStyle({ ss, files: delta, triggers, props: { ...run1.props }, mocks: { UrlFetchApp: geminiFake({}) } });
    run2.context.continueBackfillScan();
    expect(dataRows(ss, "Master Index", 2).length).toBe(12);
    expect(run2.props.LAST_RUN_TIMESTAMP).not.toBe("2026-12-01T00:00:00.000Z");
    expect(live(triggers)).toEqual([]);
  });

  test("a stale continuation token restarts the historical search", () => {
    const { ss, triggers } = setup();
    const { context, props, logs, searchQueries } = loadWritingStyle({
      ss, historicalFiles: essays("HIST", 2), triggers, props: { BACKFILL_CONTINUATION_TOKEN: "EXPIRED" }, mocks: { UrlFetchApp: geminiFake({}) },
    });
    context.scanAndIndexWritingSamples();
    expect(logs.some((l) => l.includes("Saved continuation token rejected"))).toBe(true);
    expect(searchQueries.length).toBe(2);
    expect(dataRows(ss, "Master Index", 2).length).toBe(2);
    expect(props.BACKFILL_LAST_COMPLETED).toBeDefined();
  });

  test("no continuation is scheduled when a batch makes no progress (file-specific failures)", () => {
    const { ss, triggers } = setup();
    const failing: Record<string, any> = {};
    for (let i = 0; i < 12; i++) failing[`HIST Essay ${i}`] = NO_CANDIDATE;
    const { context, props } = loadWritingStyle({
      ss, historicalFiles: essays("HIST", 12), triggers, mocks: { UrlFetchApp: geminiFake(failing) },
    });
    context.scanAndIndexWritingSamples();
    expect(props.BACKFILL_CONTINUATION_TOKEN).toBe("HIST:10");
    expect(live(triggers)).toEqual([]);
  });

  test("a file that keeps failing classification (file-specific) is rejected after MAX_CLASSIFICATION_ATTEMPTS so the delta cursor advances", () => {
    const { ss, triggers } = setup();
    const delta = essays("DELTA", 12);
    const failing: Record<string, any> = {};
    for (let i = 0; i < 12; i++) failing[`DELTA Essay ${i}`] = NO_CANDIDATE;
    const start = "2026-12-01T00:00:00.000Z";

    let props: Record<string, string> = { LAST_RUN_TIMESTAMP: start };
    // Runs 1-2: the first batch fails every time; nothing is written and the window holds.
    for (let run = 1; run <= 2; run++) {
      const r = loadWritingStyle({ ss, files: delta, triggers, props: { ...props }, mocks: { UrlFetchApp: geminiFake(failing) } });
      r.context.scanAndIndexWritingSamples();
      props = { ...r.props };
      expect(props.LAST_RUN_TIMESTAMP).toBe(start);
      expect(dataRows(ss, "Rejected Files", 1).length).toBe(0);
      expect(Object.values(r.context.loadClassificationFailures(r.context.PropertiesService.getScriptProperties()))).toEqual(new Array(10).fill(run));
    }

    // Run 3: the third failure rejects those ten files, which is progress, so a continuation is scheduled.
    const run3 = loadWritingStyle({ ss, files: delta, triggers, props: { ...props }, mocks: { UrlFetchApp: geminiFake(failing) } });
    run3.context.scanAndIndexWritingSamples();
    props = { ...run3.props };
    const rejected = dataRows(ss, "Rejected Files", 1);
    expect(rejected.length).toBe(10);
    expect(String(rejected[0]![8])).toContain("classification failed 3 times");
    expect(props.CLASSIFICATION_FAILURES).toBeUndefined();
    expect(props.LAST_RUN_TIMESTAMP).toBe(start);
    expect(live(triggers).map((t) => t.handler)).toEqual(["continueBackfillScan"]);

    // Continuation: the rejected files are skipped zero-token, the delta pass finishes, and the window advances.
    const run4 = loadWritingStyle({ ss, files: delta, triggers, props: { ...props }, mocks: { UrlFetchApp: geminiFake(failing) } });
    run4.context.continueBackfillScan();
    expect(run4.props.LAST_RUN_TIMESTAMP).not.toBe(start);
    expect(Object.keys(run4.context.loadClassificationFailures(run4.context.PropertiesService.getScriptProperties())).length).toBe(2);
  });

  /** Runs the same failing delta batch `runs` times and returns the final props and the logs of the last run. */
  function runRepeatedly(answer: any, runs: number, opts: { mocks?: Record<string, any> } = {}) {
    const { ss, triggers } = setup();
    const start = "2026-12-01T00:00:00.000Z";
    const delta = essays("DELTA", 3);
    let props: Record<string, string> = { LAST_RUN_TIMESTAMP: start };
    let logs: string[] = [];
    let calls: string[] = [];
    let context: any;
    for (let run = 1; run <= runs; run++) {
      calls = [];
      const r = loadWritingStyle({
        ss, files: delta, historicalFiles: essays("HIST", 2), triggers, props: { ...props },
        mocks: { UrlFetchApp: geminiFake({ "DELTA Essay 1": answer }, calls), ...(opts.mocks || {}) },
      });
      r.context.scanAndIndexWritingSamples();
      props = { ...r.props };
      logs = r.logs;
      context = r.context;
    }
    return { ss, triggers, props, logs, calls, start, context };
  }

  for (const [label, answer] of [
    ["HTTP 401", { status: 401, body: JSON.stringify({ error: { code: 401, status: "UNAUTHENTICATED" } }) }],
    ["HTTP 403", { status: 403, body: JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED" } }) }],
    ["HTTP 400 invalid API key", {
      status: 400,
      body: JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }),
    }],
  ] as const) {
    test(`a Gemini key/auth error (${label}) halts the run like quota and never counts against the file`, () => {
      const { ss, triggers, props, logs, calls, start } = runRepeatedly(answer, 4);
      expect(calls).toEqual(["DELTA Essay 1"]); // last run: halted at the failing file; Essay 2 never reached
      expect(dataRows(ss, "Rejected Files", 1).length).toBe(0);
      expect(props.CLASSIFICATION_FAILURES).toBeUndefined();
      expect(props.LAST_RUN_TIMESTAMP).toBe(start);
      expect(live(triggers)).toEqual([]);
      expect(logs.some((l) => l.startsWith("[HALT] Gemini API key/auth error"))).toBe(true);
      expect(logs.some((l) => l.includes("Gemini API Key or Auth Error (Pipeline Paused)"))).toBe(true);
    });
  }

  test("a missing GEMINI_API_KEY halts the run without counting against any file", () => {
    const { ss, triggers } = setup();
    const { context, props, logs } = loadWritingStyle({
      ss, files: essays("DELTA", 3), triggers, props: { GEMINI_API_KEY: "", LAST_RUN_TIMESTAMP: "2026-12-01T00:00:00.000Z" },
      mocks: { UrlFetchApp: geminiFake({}) },
    });
    context.scanAndIndexWritingSamples();
    expect(props.CLASSIFICATION_FAILURES).toBeUndefined();
    expect(props.LAST_RUN_TIMESTAMP).toBe("2026-12-01T00:00:00.000Z");
    expect(logs.some((l) => l.startsWith("[HALT] Gemini API key/auth error"))).toBe(true);
  });

  for (const [label, answer] of [
    ["HTTP 500", { status: 500, body: "Internal error" }],
    ["HTTP 502", { status: 502, body: "Bad gateway" }],
    ["HTTP 504", { status: 504, body: "Gateway timeout" }],
  ] as const) {
    test(`a transient Gemini error (${label}) halts the batch, keeps the cursors and never counts against the file`, () => {
      const { ss, props, logs, calls, start } = runRepeatedly(answer, 4);
      expect(calls).toEqual(["DELTA Essay 1"]); // last run: halted at the failing file; Essay 2 never reached
      expect(dataRows(ss, "Rejected Files", 1).length).toBe(0);
      expect(dataRows(ss, "Master Index", 2).map((r) => r[0])).toEqual(["DELTA Essay 0"]);
      expect(props.CLASSIFICATION_FAILURES).toBeUndefined();
      expect(props.LAST_RUN_TIMESTAMP).toBe(start);
      expect(logs.some((l) => l.includes("Gemini API Transient Error (Batch Halted)"))).toBe(true);
    });
  }

  test("a network exception from UrlFetchApp is transient and never counts against the file", () => {
    let n = 0;
    const urlFetchApp = createUrlFetchAppMock((_url, opts) => {
      n++;
      if (n === 2) throw new Error("Exception: Address unavailable: https://generativelanguage.googleapis.com");
      return geminiFake({}).fetch(_url, opts);
    });
    const { ss, triggers } = setup();
    const { context, props, logs } = loadWritingStyle({
      ss, files: essays("DELTA", 3), triggers, props: { LAST_RUN_TIMESTAMP: "2026-12-01T00:00:00.000Z" },
      mocks: { UrlFetchApp: urlFetchApp },
    });
    context.scanAndIndexWritingSamples();
    expect(props.CLASSIFICATION_FAILURES).toBeUndefined();
    expect(props.LAST_RUN_TIMESTAMP).toBe("2026-12-01T00:00:00.000Z");
    expect(dataRows(ss, "Rejected Files", 1).length).toBe(0);
    expect(logs.some((l) => l.includes("Gemini API Transient Error (Batch Halted)"))).toBe(true);
  });

  test("a transient halt in the historical pass keeps the backfill cursor before the failing file", () => {
    const { ss, triggers } = setup();
    const { context, props } = loadWritingStyle({
      ss, historicalFiles: essays("HIST", 5), triggers, props: { BACKFILL_CONTINUATION_TOKEN: "HIST:1" },
      mocks: { UrlFetchApp: geminiFake({ "HIST Essay 2": { status: 500, body: "Internal error" } }) },
    });
    context.scanAndIndexWritingSamples();
    expect(props.BACKFILL_CONTINUATION_TOKEN).toBe("HIST:1");
    expect(props.CLASSIFICATION_FAILURES).toBeUndefined();
    expect(live(triggers).map((t) => t.handler)).toEqual(["continueBackfillScan"]); // retried soon, progress was made
  });

  test("a file-specific failure (no candidate text, non-key HTTP 400) counts toward MAX_CLASSIFICATION_ATTEMPTS", () => {
    const badRequest = { status: 400, body: JSON.stringify({ error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" } }) };
    for (const answer of [NO_CANDIDATE, badRequest]) {
      const one = runRepeatedly(answer, 1);
      expect(one.context.loadClassificationFailures(one.context.PropertiesService.getScriptProperties())).toEqual({
        [`DELTA_${"1".padStart(28, "0")}`]: 1,
      });
      const three = runRepeatedly(answer, 3);
      expect(dataRows(three.ss, "Rejected Files", 1).map((r) => r[3])).toEqual(["Classification Failed Repeatedly"]);
      expect(three.props.CLASSIFICATION_FAILURES).toBeUndefined();
    }
  });

  test("classifyGeminiFailure sorts error strings by kind", () => {
    const { context } = loadWritingStyle();
    const kind = (m: string) => context.classifyGeminiFailure("Error: " + m);
    expect(kind('Gemini API client error on "m" (HTTP 401): x')).toBe("auth");
    expect(kind('Gemini API client error on "m" (HTTP 403): x')).toBe("auth");
    expect(kind('Gemini API client error on "m" (HTTP 400): {"reason":"API_KEY_INVALID"}')).toBe("auth");
    expect(kind("GEMINI_API_KEY script property missing")).toBe("auth");
    expect(kind('Model "m" hit daily quota limit (HTTP 429): x')).toBe("quota");
    expect(kind('Model "m" quota/throttle exhausted (HTTP 503): x')).toBe("quota");
    expect(kind("All Gemini models in dynamic ladder failed or exhausted quota")).toBe("quota");
    expect(kind('Model "m" returned HTTP 500: x')).toBe("transient");
    expect(kind('Model "m" returned HTTP 408: x')).toBe("transient");
    expect(kind('Exception calling model "m": Exception: Address unavailable')).toBe("transient");
    expect(kind('Model "m" returned no candidate text.')).toBe("file");
    expect(kind('Gemini API client error on "m" (HTTP 400): Request contains an invalid argument.')).toBe("file");
    expect(kind('Model "m" returned HTTP 404: not found')).toBe("file");
  });

  test("scanAndIndexWritingSamples skips when another scan holds the script lock", () => {
    const { ss } = setup();
    const { context, logs, searchQueries } = loadWritingStyle({
      ss,
      historicalFiles: essays("HIST", 1),
      mocks: { LockService: { getScriptLock: () => ({ tryLock: () => false, releaseLock: () => {} }) } },
    });
    context.scanAndIndexWritingSamples();
    expect(searchQueries).toEqual([]);
    expect(logs.some((l) => l.startsWith("[LOCKED]"))).toBe(true);
  });

  test("setupAllTriggers also clears a pending continuation trigger", () => {
    const triggers: TriggerEntry[] = [{ handler: "continueBackfillScan", afterMs: 60000 }];
    const { context } = loadWritingStyle({ triggers });
    context.setupAllTriggers();
    expect(live(triggers).map((t) => t.handler)).not.toContain("continueBackfillScan");
  });
});

// ---------------------------------------------------------------------------
// #10 Phase 2: revision-based co-authorship verification & 3-way routing
// ---------------------------------------------------------------------------

const ME = { me: true, emailAddress: OWNER, displayName: "Wryen Meek" };
const OTHER = { me: false, emailAddress: "teammate@example.com", displayName: "Teammate" };

interface DriveFileFixture {
  meta?: Record<string, any> | Error;
  revisions?: any[][] | Error; // pages of revisions
}

/** Drive v3 Advanced Service fake keyed by file ID; records every call. */
function driveFake(fixtures: Record<string, DriveFileFixture>, calls: string[] = []) {
  return {
    Files: {
      get: (id: string, opts: any) => {
        calls.push(`Files.get:${id}`);
        expect(opts.fields).toContain("modifiedByMeTime");
        const f = fixtures[id]?.meta;
        if (f instanceof Error) throw f;
        return { id, ...(f || {}) };
      },
    },
    Revisions: {
      list: (id: string, opts: any) => {
        const page = opts.pageToken ? Number(opts.pageToken) : 0;
        calls.push(`Revisions.list:${id}:${page}`);
        const pages = fixtures[id]?.revisions;
        if (pages instanceof Error) throw pages;
        const list = pages || [[]];
        return {
          revisions: (list[page] || []).map((u, i) => ({ id: `${page}-${i}`, lastModifyingUser: u })),
          nextPageToken: page + 1 < list.length ? String(page + 1) : undefined,
        };
      },
    },
  };
}

describe("Writing Style Index — Phase 2 verifyAuthorship", () => {
  function verify(fixture: DriveFileFixture, isOwned: boolean, opts: { editors?: number; drive?: boolean } = {}) {
    const calls: string[] = [];
    const mocks = opts.drive === false ? {} : { Drive: driveFake({ F: fixture }, calls) };
    const { context } = loadWritingStyle({ mocks });
    const config = vm.runInContext("DEFAULT_CONFIG", context);
    const file = makeFile({ id: "F", name: "f", editors: opts.editors });
    const res = JSON.parse(JSON.stringify(context.verifyAuthorship(file, config, isOwned)));
    return { ...res, calls };
  }

  test("non-owned: modifiedByMeTime is enough and skips the revision call", () => {
    const r = verify({ meta: { modifiedByMeTime: "2025-05-01T00:00:00Z", lastModifyingUser: OTHER } }, false);
    expect(r.status).toBe("CO_AUTHORED");
    expect(r.calls).toEqual(["Files.get:F"]);
  });

  test("non-owned: lastModifyingUser = Wryen counts as a Wryen revision", () => {
    const r = verify({ meta: { lastModifyingUser: { me: false, emailAddress: "WryenMeek@gmail.com" } } }, false);
    expect(r.status).toBe("CO_AUTHORED");
    expect(r.calls).toEqual(["Files.get:F"]);
  });

  test("non-owned: a Wryen revision on a later page (display-name fallback) is found", () => {
    const r = verify({ meta: { lastModifyingUser: OTHER }, revisions: [[OTHER, OTHER], [{ me: false, displayName: "Wryen Meek" }]] }, false);
    expect(r.status).toBe("CO_AUTHORED");
    expect(r.calls).toEqual(["Files.get:F", "Revisions.list:F:0", "Revisions.list:F:1"]);
  });

  test("non-owned: zero Wryen revisions is NOT_AUTHOR", () => {
    const r = verify({ meta: { lastModifyingUser: OTHER }, revisions: [[OTHER, null]] }, false);
    expect(r.status).toBe("NOT_AUTHOR");
    expect(r.evidence).toBe("no Wryen revisions in 2 revision(s)");
  });

  test("non-owned: unavailable revision history falls back to NOT_AUTHOR (legacy Rule 2)", () => {
    const denied = verify({ meta: new Error("403 insufficientFilePermissions"), revisions: new Error("403 insufficientFilePermissions") }, false);
    expect(denied.status).toBe("NOT_AUTHOR");
    expect(denied.evidence).toBe("revision history unavailable");
    const noService = verify({}, false, { drive: false });
    expect(noService.status).toBe("NOT_AUTHOR");
  });

  test("owned: every revision by Wryen is SOLE_AUTHOR even when the file has editors", () => {
    const r = verify({ meta: { lastModifyingUser: ME }, revisions: [[ME, { me: true }]] }, true, { editors: 3 });
    expect(r.status).toBe("SOLE_AUTHOR");
  });

  test("owned: another user's revision, or an unattributed one, is CO_AUTHORED", () => {
    expect(verify({ meta: { lastModifyingUser: ME }, revisions: [[ME], [OTHER]] }, true).status).toBe("CO_AUTHORED");
    expect(verify({ meta: { lastModifyingUser: ME }, revisions: [[ME, null]] }, true).status).toBe("CO_AUTHORED");
  });

  test("owned: lastModifyingUser = someone else short-circuits before listing revisions", () => {
    const r = verify({ meta: { lastModifyingUser: OTHER } }, true);
    expect(r.status).toBe("CO_AUTHORED");
    expect(r.calls).toEqual(["Files.get:F"]);
  });

  test("owned: unavailable revision history falls back to the legacy editors check", () => {
    const err = { meta: new Error("boom"), revisions: new Error("boom") };
    expect(verify(err, true, { editors: 0 }).status).toBe("SOLE_AUTHOR");
    const shared = verify(err, true, { editors: 2 });
    expect(shared.status).toBe("CO_AUTHORED");
    expect(shared.evidence).toBe("revision history unavailable; 2 editor(s)");
    expect(verify({}, true, { drive: false, editors: 0 }).status).toBe("SOLE_AUTHOR");
  });
});

describe("Writing Style Index — Phase 2 three-way routing", () => {
  function runRouting() {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const specs: FakeFileSpec[] = [
      { id: "OWNED_SOLE_0000000000000000000000", name: "Owned Sole", editors: 2, text: words(200) },
      { id: "OWNED_COEDIT_000000000000000000000", name: "Owned Coedited", text: words(200) },
      { id: "SHARED_WRYEN_000000000000000000000", name: "Shared With Wryen", owner: "partner@example.com", text: words(200) },
      { id: "SHARED_NONE_0000000000000000000000", name: "Shared Untouched", owner: "partner@example.com", text: words(200) },
      { id: "SHARED_AI_00000000000000000000000", name: "Shared AI Doc", owner: "partner@example.com", text: words(200),
        description: "" },
      { id: "OWNED_LOWCONF_00000000000000000000", name: "Owned Low Confidence", text: words(200) },
    ];
    const driveCalls: string[] = [];
    const Drive = driveFake(
      {
        OWNED_SOLE_0000000000000000000000: { meta: { lastModifyingUser: ME }, revisions: [[ME, ME]] },
        OWNED_COEDIT_000000000000000000000: { meta: { lastModifyingUser: ME }, revisions: [[ME, OTHER]] },
        SHARED_WRYEN_000000000000000000000: { meta: { lastModifyingUser: OTHER }, revisions: [[OTHER, ME]] },
        SHARED_NONE_0000000000000000000000: { meta: { lastModifyingUser: OTHER }, revisions: [[OTHER]] },
        SHARED_AI_00000000000000000000000: { meta: { modifiedByMeTime: "2025-01-01T00:00:00Z" } },
      },
      driveCalls
    );
    const files = specs.map(makeFile);
    const calls: string[] = [];
    const loaded = loadWritingStyle({
      ss,
      files,
      mocks: {
        Drive,
        UrlFetchApp: geminiFake(
          {
            "Shared AI Doc": classification({ isAiGenerated: true }),
            "Owned Low Confidence": classification({ confidenceScore: 0.4 }),
          },
          calls
        ),
      },
    });
    loaded.context.scanAndIndexWritingSamples();
    return { ss, contract, calls, driveCalls, files };
  }

  test("owned+sole auto-indexes, co-authored goes to Review_Queue, non-owned without Wryen revisions is rejected", () => {
    const { ss, contract, calls } = runRouting();
    expect(dataRows(ss, "Master Index", 2).map((r) => r[0])).toEqual(["Owned Sole"]);
    expect(dataRows(ss, "Review_Queue", 1).map((r) => r[0]).sort()).toEqual(
      ["Owned Coedited", "Owned Low Confidence", "Shared With Wryen"].sort()
    );
    const rejected = dataRows(ss, "Rejected Files", 1);
    const untouched = rejected.find((r) => r[0] === "Shared Untouched")!;
    expect(untouched.length).toBe(contract.REJECTED_LOG!.length);
    expect(untouched[col(contract, "REJECTED_LOG", "Rejection Category") - 1]).toBe("Non-Wryen Author / Shared Document");
    expect(untouched[col(contract, "REJECTED_LOG", "Detailed Rejection Reason") - 1]).toContain("no Wryen revisions");
    expect(calls).not.toContain("Shared Untouched"); // rejected zero-token, before Gemini
    expect(calls).toContain("Shared With Wryen");
  });

  test("Evals_Log marks co-authored queue entries and owned low-confidence files skip the revision lookup", () => {
    const { ss, driveCalls } = runRouting();
    const actions = Object.fromEntries(dataRows(ss, "Evals_Log", 1).map((r) => [r[1], r[5]]));
    expect(actions["Owned Sole"]).toBe("AUTO_INDEXED");
    expect(actions["Owned Coedited"]).toBe("QUEUED_CO_AUTHORED");
    expect(actions["Shared With Wryen"]).toBe("QUEUED_CO_AUTHORED");
    expect(actions["Owned Low Confidence"]).toBe("QUEUED_FOR_REVIEW");
    expect(driveCalls.some((c) => c.includes("OWNED_LOWCONF"))).toBe(false);
  });

  test("AI-flagged co-authored files are rejected without writing metadata onto someone else's file", () => {
    const { ss, files } = runRouting();
    expect(dataRows(ss, "Rejected Files", 1).some((r) => r[0] === "Shared AI Doc")).toBe(true);
    const sharedAi = files.find((f) => f.getId() === "SHARED_AI_00000000000000000000000")!;
    expect(sharedAi.getDescription()).toBe("");
  });

  test("non-owned files caught by the free title/folder/description filters never reach the revision lookup", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const ss = seededSpreadsheet(readContract(boot.context));
    const shared = { owner: "partner@example.com", text: words(200) };
    const specs: FakeFileSpec[] = [
      { id: "SHARED_PREFIX_00000000000000000000", name: "Accepted: Team sync", ...shared },
      { id: "SHARED_KEYWORD_0000000000000000000", name: "Quarterly invoice", ...shared },
      { id: "SHARED_TAGGED_00000000000000000000", name: "Tagged Doc", ...shared,
        description: JSON.stringify({ schema_v: 1, author_type: "ai_generated", tagged_by: "gemini_auto" }) },
      { id: "SHARED_PLAIN_000000000000000000000", name: "Shared Plain", ...shared },
    ];
    const driveCalls: string[] = [];
    const Drive = driveFake(
      { SHARED_PLAIN_000000000000000000000: { meta: { lastModifyingUser: OTHER }, revisions: [[OTHER]] } },
      driveCalls
    );
    const loaded = loadWritingStyle({ ss, files: specs.map(makeFile), mocks: { Drive, UrlFetchApp: geminiFake({}) } });
    loaded.context.scanAndIndexWritingSamples();

    expect(dataRows(ss, "Rejected Files", 1).map((r) => r[0]).sort()).toEqual(
      ["Accepted: Team sync", "Quarterly invoice", "Shared Plain", "Tagged Doc"].sort()
    );
    expect(driveCalls.some((c) => c.includes("SHARED_PREFIX") || c.includes("SHARED_KEYWORD") || c.includes("SHARED_TAGGED"))).toBe(false);
    expect(driveCalls.some((c) => c.includes("SHARED_PLAIN"))).toBe(true);
  });

  test("the provenance-marker tag path stamps owned files only", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const ss = seededSpreadsheet(readContract(boot.context));
    const marked = words(200) + " spark-provenance: ai_generated";
    const files = [
      makeFile({ id: "OWNED_MARKED_000000000000000000000", name: "Owned Marked", text: marked }),
      makeFile({ id: "SHARED_MARKED_00000000000000000000", name: "Shared Marked", owner: "partner@example.com", text: marked }),
    ];
    const Drive = driveFake({ SHARED_MARKED_00000000000000000000: { meta: { modifiedByMeTime: "2025-01-01T00:00:00Z" } } }, []);
    const { context, logs } = loadWritingStyle({ ss, files, mocks: { Drive, UrlFetchApp: geminiFake({}) } });
    context.scanAndIndexWritingSamples();
    expect(dataRows(ss, "Rejected Files", 1).map((r) => r[0]).sort()).toEqual(["Owned Marked", "Shared Marked"]);
    expect(JSON.parse(files[0]!.getDescription()).author_type).toBe("ai_generated");
    expect(files[1]!.getDescription()).toBe("");
    expect(logs.some((l) => l.startsWith("[SKIP_TAG] Not tagging SHARED_MARKED") && l.includes("not owned"))).toBe(true);
  });

  test("every tag write goes through canTagFile: unchecked or non-owned files are never tagged, whatever the call site", () => {
    const owned = makeFile({ id: "OWNED_DIRECT_000000000000000000000", name: "Owned Direct" });
    const shared = makeFile({ id: "SHARED_DIRECT_00000000000000000000", name: "Shared Direct", owner: "partner@example.com" });
    const unchecked = makeFile({ id: "UNCHECKED_DIRECT_00000000000000000", name: "Unchecked Direct" });
    const { context } = loadWritingStyle({ files: [owned, shared, unchecked] });
    context.recordFileOwnership(owned.getId(), true);
    context.recordFileOwnership(shared.getId(), false);
    for (const f of [owned, shared, unchecked]) {
      // e.g. a later pre-screen call such as tagAsAiGenerated(fileId, 'gemini_decision', [])
      context.tagAsAiGenerated(f.getId(), "gemini_decision", []);
    }
    expect(JSON.parse(owned.getDescription()).author_type).toBe("ai_generated");
    expect(shared.getDescription()).toBe("");
    expect(unchecked.getDescription()).toBe("");
    context.tagAsHumanAuthored(shared, classification());
    context.tagAsHumanAuthored(unchecked, classification());
    expect(shared.getDescription()).toBe("");
    expect(unchecked.getDescription()).toBe("");
  });

  test("Rejected Files rows for co-authored files someone else owns do not carry Wryen's author label", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const files = [
      makeFile({ id: "SHARED_SHORT_000000000000000000000", name: "Shared Short", owner: "partner@example.com", text: words(20) }),
      makeFile({ id: "SHARED_FAILS_000000000000000000000", name: "Shared Fails", owner: "partner@example.com", text: words(200) }),
      makeFile({ id: "OWNED_FAILS_0000000000000000000000", name: "Owned Fails", text: words(200) }),
    ];
    const Drive = driveFake({
      SHARED_SHORT_000000000000000000000: { meta: { modifiedByMeTime: "2025-01-01T00:00:00Z" } },
      SHARED_FAILS_000000000000000000000: { meta: { modifiedByMeTime: "2025-01-01T00:00:00Z" } },
    }, []);
    const noCandidate = { status: 200, body: JSON.stringify({ candidates: [{ finishReason: "OTHER" }] }) };
    const { context } = loadWritingStyle({
      ss, files,
      mocks: { Drive, UrlFetchApp: geminiFake({ "Shared Fails": noCandidate, "Owned Fails": noCandidate }) },
    });
    // One attempt is enough to reject; the config value comes from DEFAULT_CONFIG, so lower it for this run.
    vm.runInContext("DEFAULT_CONFIG.MAX_CLASSIFICATION_ATTEMPTS = 1", context);
    context.scanAndIndexWritingSamples();
    const authorIdx = 2;
    const byName = Object.fromEntries(dataRows(ss, "Rejected Files", 1).map((r) => [r[0], r[authorIdx]]));
    expect(byName["Shared Short"]).toBe("partner@example.com");
    expect(byName["Shared Fails"]).toBe("partner@example.com");
    expect(byName["Owned Fails"]).toBe(`Wryen Meek (${OWNER})`);
  });

  test("approving a co-authored queue row does not tag the other owner's file", () => {
    const { ss, contract, files } = runRouting();
    const queue = ss.sheet("Review_Queue");
    const statusIdx = col(contract, "REVIEW_QUEUE", "Review Status") - 1;
    for (const r of queue.rows.slice(1)) r[statusIdx] = "APPROVED";
    const loaded = loadWritingStyle({ ss, files });
    loaded.context.syncApprovedReviewsFromQueue();
    expect(dataRows(ss, "Master Index", 2).length).toBe(4);
    const desc = (id: string) => files.find((f) => f.getId() === id)!.getDescription();
    expect(desc("SHARED_WRYEN_000000000000000000000")).toBe("");
    expect(JSON.parse(desc("OWNED_COEDIT_000000000000000000000")).author_type).toBe("human");
  });
});

describe("Writing Style Index — folder date-cutoff exclusions (#21)", () => {
  test("DEFAULT_CONFIG mirrors AI system folders and gates Job-Search folders at 2026-01-01", () => {
    const { context } = loadWritingStyle();
    const cfg = vm.runInContext("DEFAULT_CONFIG", context);
    const jobSearchIds = [
      "1wMdrh4vcjcoOvtZ_4EmwsTA_LPenUrVN", // Job-Search/Master-Assets
      "1q4AlOq1ZaYxR6YIponAa5Br-VHEfatWc", // Job-Search/Applications
      "1kTNBcq1JIztGdxVUMWW8loiKoweQtdub", // Job-Search
    ];
    expect(cfg.EXCLUDED_FOLDER_IDS.length).toBe(13);
    for (const id of jobSearchIds) {
      expect(cfg.EXCLUDED_FOLDER_IDS).not.toContain(id);
      expect(cfg.EXCLUDED_FOLDER_IDS_AFTER[id]).toBe("2026-01-01");
    }
  });

  test("isFolderExcludedByCutoff excludes files created on/after cutoff and preserves older files", () => {
    const { context } = loadWritingStyle();
    const cutoffs = { "1kTNBcq1JIztGdxVUMWW8loiKoweQtdub": "2026-01-01" };
    const makeCreated = (iso: string) => ({ getDateCreated: () => new Date(iso) });

    expect(context.isFolderExcludedByCutoff("1kTNBcq1JIztGdxVUMWW8loiKoweQtdub", makeCreated("2025-12-31T23:59:59Z"), cutoffs)).toBe(false);
    expect(context.isFolderExcludedByCutoff("1kTNBcq1JIztGdxVUMWW8loiKoweQtdub", makeCreated("2026-01-01T00:00:00Z"), cutoffs)).toBe(true);
    expect(context.isFolderExcludedByCutoff("1kTNBcq1JIztGdxVUMWW8loiKoweQtdub", makeCreated("2026-06-15T12:00:00Z"), cutoffs)).toBe(true);
    expect(context.isFolderExcludedByCutoff("OTHER_FOLDER_ID", makeCreated("2026-06-15T12:00:00Z"), cutoffs)).toBe(false);
    expect(context.isFolderExcludedByCutoff("1kTNBcq1JIztGdxVUMWW8loiKoweQtdub", {}, cutoffs)).toBe(false);
  });
});

describe("Writing Style Index — reopened #8/#10 regression checks", () => {
  test("testDryRun() succeeds on happy path with Tasks and read-only service probes (#8)", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const calls: string[] = [];
    const { context, logs } = loadWritingStyle({
      ss,
      mocks: {
        Tasks: {
          Tasklists: {
            list: () => {
              calls.push("Tasks.Tasklists.list");
              return { items: [{ id: "@default" }] };
            },
          },
        },
        Drive: {
          Revisions: {
            list: () => {
              calls.push("Drive.Revisions.list");
              return { revisions: [] };
            },
          },
          Comments: {
            list: () => {
              calls.push("Drive.Comments.list");
              return { comments: [] };
            },
          },
        },
        Gmail: {
          Users: {
            Messages: {
              list: () => {
                calls.push("Gmail.Users.Messages.list");
                return { messages: [] };
              },
            },
          },
        },
      },
    });
    expect(() => context.testDryRun()).not.toThrow();
    expect(calls).toContain("Tasks.Tasklists.list");
    expect(calls).toContain("Drive.Revisions.list");
    expect(calls).toContain("Drive.Comments.list");
    expect(calls).toContain("Gmail.Users.Messages.list");
    expect(logs.some((l) => l.includes("ERROR"))).toBe(false);
  });

  test("isCurrentUserAuthor rejects mismatched emailAddress even when displayName matches (#10)", () => {
    const { context } = loadWritingStyle();
    const cfg = { PRIMARY_USER_EMAIL: OWNER, AUTHOR_DISPLAY_NAMES: ["Wryen Meek"] };
    expect(context.isCurrentUserAuthor({ displayName: "Wryen Meek", emailAddress: "other@example.com" }, cfg)).toBe(false);
    expect(context.isCurrentUserAuthor({ displayName: "Wryen Meek", emailAddress: OWNER }, cfg)).toBe(true);
    expect(context.isCurrentUserAuthor({ displayName: "Wryen Meek" }, cfg)).toBe(true);
    expect(context.isCurrentUserAuthor({ me: true, emailAddress: "other@example.com" }, cfg)).toBe(true);
  });

  test("listRevisionAuthors appends null sentinel when truncated at MAX_REVISION_PAGES (#10)", () => {
    let pageCalls = 0;
    const { context } = loadWritingStyle({
      mocks: {
        Drive: {
          Revisions: {
            list: () => {
              pageCalls++;
              return {
                nextPageToken: `tok-${pageCalls}`,
                revisions: [{ id: String(pageCalls), lastModifyingUser: { emailAddress: OWNER } }],
              };
            },
          },
        },
      },
    });
    const authors = context.listRevisionAuthors("BIG_FILE");
    expect(pageCalls).toBe(10);
    expect(authors[authors.length - 1]).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #11 Phase 3: Multi-modality expansion (Gmail Sent & Drive Comments/Replies)
// ---------------------------------------------------------------------------

describe("Writing Style Index — Phase 3 email stripping & Gmail ingestion", () => {
  test("stripEmailBody strips reply chains, inline quotes, forwarded blocks, signatures, and mobile footers", () => {
    const { context } = loadWritingStyle();

    const replyFixture = [
      "Here is my direct feedback on the proposal.",
      "",
      "On Mon, Mar 10, 2025 at 9:15 AM Alice <alice@example.com> wrote:",
      "> Thanks for sending this over.",
      "> Let me know what you think.",
    ].join("\n");
    expect(context.stripEmailBody(replyFixture)).toBe("Here is my direct feedback on the proposal.");

    const inlineFixture = [
      "First paragraph of original prose.",
      "> quoted line one",
      "  > indented quote line two",
      "Second paragraph of original prose.",
    ].join("\n");
    expect(context.stripEmailBody(inlineFixture)).toBe(
      "First paragraph of original prose.\nSecond paragraph of original prose."
    );

    const forwardedFixture = [
      "FYI — see the note below for context.",
      "",
      "---------- Forwarded message ---------",
      "From: Bob <bob@example.com>",
      "Subject: Old thread",
      "Quoted forwarded body that must not be counted.",
    ].join("\n");
    expect(context.stripEmailBody(forwardedFixture)).toBe("FYI — see the note below for context.");

    const sigAndFooterFixture = [
      "Short closing note.",
      "Sent from my iPhone",
      "-- ",
      "Wryen Meek",
      "Game Designer & Writer",
    ].join("\n");
    expect(context.stripEmailBody(sigAndFooterFixture)).toBe("Short closing note.");
  });

  test("scanSentEmails enforces MIN_WORD_COUNT post-strip and routes Email modality rows", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);

    const shortAfterStrip = [
      "Only ten real words in my actual reply here today.",
      "",
      "On Tue, Jan 7, 2025 at 10:00 AM Bob <bob@example.com> wrote:",
      "> " + words(200),
    ].join("\n");
    const longRealEmail = words(180) + "\n\n--\nWryen Meek\nSent from my iPhone";

    const byId: Record<string, any> = {
      msg_short: {
        id: "msg_short",
        payload: {
          headers: [
            { name: "Subject", value: "Quick Reply" },
            { name: "Date", value: "2025-01-07T12:00:00Z" },
          ],
          mimeType: "text/plain",
          body: { data: shortAfterStrip },
        },
      },
      msg_long: {
        id: "msg_long",
        payload: {
          headers: [
            { name: "Subject", value: "Campaign Design Notes" },
            { name: "Date", value: "2025-01-08T12:00:00Z" },
          ],
          mimeType: "text/plain",
          body: { data: longRealEmail },
        },
      },
    };
    const calls: string[] = [];
    const { context } = loadWritingStyle({
      ss,
      mocks: {
        Utilities: {
          ...createUtilitiesMock(),
          base64DecodeWebSafe: (s: string) => s,
          newBlob: (b: string) => ({ getDataAsString: () => b }),
        },
        Gmail: {
          Users: {
            Messages: {
              list: () => ({ messages: [{ id: "msg_short" }, { id: "msg_long" }] }),
              get: (_u: string, id: string) => byId[id],
            },
          },
        },
        UrlFetchApp: geminiFake({ "Campaign Design Notes": classification() }, calls),
      },
    });
    const config = context.loadSystemConfig(ss);
    const existingIds = context.getIndexedFileIds(ss, config);
    const res = context.scanSentEmails(ss, config, existingIds);

    expect(calls).toEqual(["Campaign Design Notes"]);
    expect(res.rejectedRows.length).toBe(1);
    expect(res.rejectedRows[0][0]).toBe("Quick Reply");
    expect(res.rejectedRows[0][8]).toContain("Post-strip word count");
    expect(res.masterRows.length).toBe(1);
    expect(res.masterRows[0].length).toBe(contract.MASTER_INDEX!.length);
    expect(res.masterRows[0][col(contract, "MASTER_INDEX", "Modality") - 1]).toBe("Email");
  });
});

describe("Writing Style Index — Phase 3 Drive Comments/Replies & cross-modality dedup", () => {
  test("scanDriveCommentsForFile calls Drive.Comments.get / Drive.Replies.get and skips empty resolve actions", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const fetchedComments: string[] = [];
    const fetchedReplies: string[] = [];
    const calls: string[] = [];

    const file = makeFile({ id: "DOC_WITH_COMMENTS_000000000000", name: "Design Doc" });
    const { context } = loadWritingStyle({
      ss,
      files: [file],
      mocks: {
        Drive: {
          Comments: {
            list: () => ({
              comments: [{ id: "c1", replies: [{ id: "r_resolve" }, { id: "r_text" }] }],
            }),
            get: (_fid: string, cid: string) => {
              fetchedComments.push(cid);
              return {
                id: cid,
                content: words(170),
                author: { emailAddress: OWNER, me: true },
                createdTime: "2025-02-01T12:00:00Z",
                replies: [{ id: "r_resolve" }, { id: "r_text" }],
              };
            },
          },
          Replies: {
            get: (_fid: string, _cid: string, rid: string) => {
              fetchedReplies.push(rid);
              if (rid === "r_resolve") {
                return { id: rid, action: "resolve", content: "", author: { emailAddress: OWNER, me: true } };
              }
              return {
                id: rid,
                action: "",
                content: words(165),
                author: { emailAddress: OWNER, me: true },
                createdTime: "2025-02-02T12:00:00Z",
              };
            },
          },
        },
        UrlFetchApp: geminiFake(
          {
            "Design Doc [Comment]": classification(),
            "Design Doc [Reply]": classification({ confidenceScore: 0.6, hasAmbiguity: true }),
          },
          calls
        ),
      },
    });
    const config = context.loadSystemConfig(ss);
    const existingIds = context.getIndexedFileIds(ss, config);
    const res = context.scanDriveCommentsForFile(ss, file, config, existingIds);

    expect(fetchedComments).toEqual(["c1"]);
    expect(fetchedReplies).toEqual(["r_resolve", "r_text"]);
    expect(calls).toEqual(["Design Doc [Comment]", "Design Doc [Reply]"]);
    expect(res.masterRows.length).toBe(1);
    expect(res.masterRows[0][col(contract, "MASTER_INDEX", "Modality") - 1]).toBe("Comment");
    expect(res.queueRows.length).toBe(1);
    expect(res.queueRows[0][col(contract, "REVIEW_QUEUE", "Modality") - 1]).toBe("Comment");
    expect(res.queueRows[0][col(contract, "REVIEW_QUEUE", "File ID") - 1]).toBe(
      "comment:DOC_WITH_COMMENTS_000000000000:c1:r_text"
    );
  });

  test("getIndexedFileIds deduplicates Drive, Gmail, and Comment IDs without cross-modality collisions", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);

    const mRow = new Array(contract.MASTER_INDEX!.length).fill("");
    mRow[col(contract, "MASTER_INDEX", "Source URL") - 1] = "https://mail.google.com/mail/u/0/#all/18f1234567890abcd";
    ss.sheet("Master Index").appendRow(mRow);

    const qRow = new Array(contract.REVIEW_QUEUE!.length).fill("");
    qRow[col(contract, "REVIEW_QUEUE", "File ID") - 1] = "comment:DOC_000000000000000000000:c1:r2";
    ss.sheet("Review_Queue").appendRow(qRow);

    const rRow = new Array(contract.REJECTED_LOG!.length).fill("");
    rRow[col(contract, "REJECTED_LOG", "File ID / URL") - 1] = "gmail:18f9999999999ffff";
    ss.sheet("Rejected Files").appendRow(rRow);

    const ids: Set<string> = boot.context.getIndexedFileIds(ss, boot.context.loadSystemConfig(ss));
    expect(ids.has("gmail:18f1234567890abcd")).toBe(true);
    expect(ids.has("comment:DOC_000000000000000000000:c1:r2")).toBe(true);
    expect(ids.has("DOC_000000000000000000000")).toBe(false);
    expect(ids.has("gmail:18f9999999999ffff")).toBe(true);
  });

  test("syncApprovedReviewsFromQueue preserves Email modality and skips DriveApp.getFileById", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const qRow = new Array(contract.REVIEW_QUEUE!.length).fill("");
    qRow[0] = "Sent Strategy Email";
    qRow[1] = "https://mail.google.com/mail/u/0/#all/18f0000000001";
    qRow[2] = "gmail:18f0000000001";
    qRow[3] = "2025";
    qRow[11] = "APPROVED";
    qRow[12] = "Email";
    ss.sheet("Review_Queue").appendRow(qRow);

    const { context } = loadWritingStyle({
      ss,
      mocks: {
        DriveApp: {
          getFileById: () => {
            throw new Error("should not call DriveApp.getFileById for Email modality");
          },
        },
      },
    });
    context.syncApprovedReviewsFromQueue();
    const master = dataRows(ss, "Master Index", 2);
    expect(master.length).toBe(1);
    expect(master[0]![col(contract, "MASTER_INDEX", "Modality") - 1]).toBe("Email");
  });

  test("CLASSIFICATION_FAILURES round-trips >9KB multi-chunk payloads, clears cleanly, and migrates legacy JSON", () => {
    const { context } = loadWritingStyle();
    const scriptProps = context.PropertiesService.getScriptProperties();

    // Legacy plain JSON migration path
    scriptProps.setProperty("CLASSIFICATION_FAILURES", JSON.stringify({ legacy_doc: 2 }));
    expect(context.loadClassificationFailures(scriptProps)).toEqual({ legacy_doc: 2 });

    // >9KB multi-chunk payload round-trip
    const large: Record<string, number> = {};
    for (let i = 0; i < 320; i++) {
      large[`FILE_${String(i).padStart(28, "0")}`] = 1;
    }
    expect(JSON.stringify(large).length).toBeGreaterThan(9000);
    context.saveClassificationFailures(scriptProps, large);
    expect(context.loadClassificationFailures(scriptProps)).toEqual(large);

    // Clearing removes all chunks
    context.saveClassificationFailures(scriptProps, {});
    expect(context.loadClassificationFailures(scriptProps)).toEqual({});
  });

  test("stripEmailBody preserves ordinary prose containing 'On ... wrote:' without email-header markers", () => {
    const { context } = loadWritingStyle();
    const body = "On Tuesday we reviewed what she wrote:\nThe strategy looks solid and ready to ship.";
    expect(context.stripEmailBody(body)).toBe(body);
  });

  test("remediateStyleIndexSheet deduplicates cross-modality Gmail URL and gmail: IDs", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const master = ss.sheet("Master Index");

    const row1 = new Array(contract.MASTER_INDEX!.length).fill("");
    row1[0] = "Email 1";
    row1[1] = "2026";
    row1[7] = "https://mail.google.com/mail/u/0/#all/18f1234567890abcd";
    master.appendRow(row1);

    const row2 = new Array(contract.MASTER_INDEX!.length).fill("");
    row2[0] = "Email 1 dup";
    row2[1] = "2026";
    row2[7] = "gmail:18f1234567890abcd";
    master.appendRow(row2);

    const { context } = loadWritingStyle({ ss });
    context.remediateStyleIndexSheet(ss, context.loadSystemConfig(ss));
    const remaining = master.getDataRange().getValues().slice(2);
    expect(remaining.length).toBe(1);
  });

  test("ensureModalityHeaders migrates legacy Master Index and Review_Queue header cells to Modality", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const master = ss.sheet("Master Index");
    const queue = ss.sheet("Review_Queue");

    // Simulate legacy tabs missing the trailing Modality header
    master.getRange(2, contract.MASTER_INDEX!.length, 1, 1).setValues([[""]]);
    queue.getRange(1, contract.REVIEW_QUEUE!.length, 1, 1).setValues([[""]]);

    const { context } = loadWritingStyle({ ss });
    context.ensureModalityHeaders(ss, context.loadSystemConfig(ss));

    expect(master.getRange(2, contract.MASTER_INDEX!.length, 1, 1).getValues()[0]?.[0]).toBe("Modality");
    expect(queue.getRange(1, contract.REVIEW_QUEUE!.length, 1, 1).getValues()[0]?.[0]).toBe("Modality");
  });

  test("evaluateAndRouteTextEntry does not sleep directly and propagates haltReason on auth/quota errors", () => {
    const ss = new FakeSpreadsheet();
    const sleeps: number[] = [];
    const { context } = loadWritingStyle({
      ss,
      mocks: {
        UrlFetchApp: {
          fetch: () => ({
            getResponseCode: () => 401,
            getContentText: () => JSON.stringify({ error: { message: "API key invalid" } }),
          }),
        },
      },
    });
    context.Utilities = {
      sleep: (ms: number) => sleeps.push(ms),
      formatDate: () => "2026-12-28",
    };
    const config = context.loadSystemConfig(ss);
    config.MIN_WORD_COUNT = 5;
    config.RATE_LIMIT_DELAY_MS = 1234;
    const out: Record<string, unknown> = { scanned: 0, evaluated: 0, masterRows: [], queueRows: [], rejectedRows: [] };
    context.evaluateAndRouteTextEntry(
      ss,
      config,
      {
        title: "Sample",
        text: "one two three four five six seven eight",
        dedupKey: "gmail:test1",
        url: "https://example.com/1",
        docYear: "2026",
        todayStr: "2026-12-28",
        modality: "Email",
        sourceLabel: "Email",
        shortReasonPrefix: "Email",
        autoAction: "AUTO_INDEXED_EMAIL",
        queueAction: "QUEUED_EMAIL",
      },
      out,
    );
    expect(out.evaluated).toBe(1);
    expect(out.haltReason).toBe("auth");
    expect(sleeps).not.toContain(1234);
  });

  test("scanDriveCommentsForFile enforces maxEntries cap and sleeps at the batch-loop seam", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const sleeps: number[] = [];
    const calls: string[] = [];
    let listCalls = 0;

    const file = makeFile({ id: "DOC_MANY_COMMENTS_000000000000", name: "Big Doc" });
    const { context } = loadWritingStyle({
      ss,
      files: [file],
      mocks: {
        Drive: {
          Comments: {
            list: () => {
              listCalls++;
              return {
                comments: [
                  { id: "c1", content: words(170), author: { emailAddress: OWNER, me: true }, createdTime: "2025-02-01T12:00:00Z" },
                  { id: "c2", content: words(170), author: { emailAddress: OWNER, me: true }, createdTime: "2025-02-02T12:00:00Z" },
                  { id: "c3", content: words(170), author: { emailAddress: OWNER, me: true }, createdTime: "2025-02-03T12:00:00Z" },
                ],
              };
            },
          },
        },
        UrlFetchApp: geminiFake(
          {
            "Big Doc [Comment]": classification(),
          },
          calls
        ),
      },
    });
    context.Utilities = {
      sleep: (ms: number) => sleeps.push(ms),
      formatDate: () => "2026-12-28",
    };
    const config = context.loadSystemConfig(ss);
    config.RATE_LIMIT_DELAY_MS = 4321;
    const existingIds = context.getIndexedFileIds(ss, config);

    // maxEntries: 0 returns immediately without calling Drive.Comments.list
    const emptyRes = context.scanDriveCommentsForFile(ss, file, config, existingIds, { maxEntries: 0 });
    expect(emptyRes.evaluated).toBe(0);
    expect(listCalls).toBe(0);

    // maxEntries: 2 stops after 2 evaluated comments and sleeps once per evaluated entry
    const res = context.scanDriveCommentsForFile(ss, file, config, existingIds, { maxEntries: 2 });
    expect(listCalls).toBe(1);
    expect(res.evaluated).toBe(2);
    expect(calls.length).toBe(2);
    expect(sleeps).toEqual([4321, 4321]);
  });

  test("scanDriveCommentsForFile halts loop without sleeping on Gemini quota error", () => {
    const boot = loadWritingStyle({ ss: new FakeSpreadsheet() });
    const contract = readContract(boot.context);
    const ss = seededSpreadsheet(contract);
    const sleeps: number[] = [];

    const file = makeFile({ id: "DOC_QUOTA_COMMENTS_00000000000", name: "Quota Doc" });
    const { context } = loadWritingStyle({
      ss,
      files: [file],
      mocks: {
        Drive: {
          Comments: {
            list: () => ({
              comments: [
                { id: "c1", content: words(170), author: { emailAddress: OWNER, me: true }, createdTime: "2025-02-01T12:00:00Z" },
                { id: "c2", content: words(170), author: { emailAddress: OWNER, me: true }, createdTime: "2025-02-02T12:00:00Z" },
              ],
            }),
          },
        },
        UrlFetchApp: {
          fetch: () => ({
            getResponseCode: () => 429,
            getContentText: () => JSON.stringify({ error: { message: "RESOURCE_EXHAUSTED quota exceeded" } }),
          }),
        },
      },
    });
    context.Utilities = {
      sleep: (ms: number) => sleeps.push(ms),
      formatDate: () => "2026-12-28",
    };
    context.classifySampleWithGemini = () => {
      throw new Error("HTTP 429 RESOURCE_EXHAUSTED quota exceeded");
    };
    const config = context.loadSystemConfig(ss);
    config.RATE_LIMIT_DELAY_MS = 4321;
    const existingIds = context.getIndexedFileIds(ss, config);
    const res = context.scanDriveCommentsForFile(ss, file, config, existingIds, { maxEntries: 5 });

    expect(res.evaluated).toBe(1);
    expect(res.haltReason).toBe("quota");
    expect(sleeps).not.toContain(4321);
  });
});
