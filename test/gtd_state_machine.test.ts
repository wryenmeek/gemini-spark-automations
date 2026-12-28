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
  createUrlFetchAppMock,
  createUtilitiesMock,
} from "./helpers/gas_mocks";

const projectsDir = path.join(import.meta.dir, "..", "projects");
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
  coreCodeMap[file] = fs.readFileSync(path.join(coreDir, file), "utf-8");
}

function loadGtdContext(mocks: Record<string, any> = {}) {
  const code = fs.readFileSync(path.join(projectsDir, "gtd-state-machine", "Code.js"), "utf-8");
  const logger = createLoggerMock();

  const context: Record<string, any> = {
    Logger: logger,
    Utilities: createUtilitiesMock(),
    CacheService: createCacheServiceMock(),
    PropertiesService: createPropertiesServiceMock({ GEMINI_API_KEY: "fake_key" }),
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
    vm.runInContext(coreCodeMap[file]!, context);
  }
  vm.runInContext(code, context);
  return { context, logs: logger.logs };
}

describe("GTD State Machine (projects/gtd-state-machine/Code.js)", () => {
  test("syncReferenceRequestLabels swaps references/pending -> references/reviewed on GTD/Done or completed task", () => {
    const labelObjects: Record<string, { getName: () => string }> = {
      "references/pending": { getName: () => "references/pending" },
      "references/reviewed": { getName: () => "references/reviewed" },
      "GTD/Done": { getName: () => "GTD/Done" },
      "GTD/Next-Action": { getName: () => "GTD/Next-Action" },
    };

    const makeThread = (id: string, initialLabels: string[]) => {
      const current = new Set(initialLabels);
      return {
        getId: () => id,
        getLabels: () => Array.from(current).map((name) => labelObjects[name]!),
        removeLabel: (l: { getName: () => string }) => current.delete(l.getName()),
        addLabel: (l: { getName: () => string }) => current.add(l.getName()),
        _labels: current,
      };
    };

    const threadDone = makeThread("thr_done", ["references/pending", "GTD/Done"]);
    const threadTaskDone = makeThread("thr_task_done", ["references/pending", "GTD/Next-Action"]);
    const threadStillOpen = makeThread("thr_open", ["references/pending", "GTD/Next-Action"]);

    const { context } = loadGtdContext({
      GmailApp: {
        getUserLabelByName: (name: string) => labelObjects[name] || null,
        search: (q: string) =>
          q.includes('label:"references/pending"') ? [threadDone, threadTaskDone, threadStillOpen] : [],
      },
      Tasks: {
        Tasks: {
          list: () => ({
            items: [
              { status: "completed", notes: "[GTD-Thread: thr_task_done]\nCandidate: Jane" },
              { status: "needsAction", notes: "[GTD-Thread: thr_open]\nCandidate: Bob" },
            ],
          }),
        },
      },
    });

    const res = context.syncReferenceRequestLabels();
    expect(res.checked).toBe(3);
    expect(res.swapped).toBe(2);

    expect(threadDone._labels.has("references/pending")).toBe(false);
    expect(threadDone._labels.has("references/reviewed")).toBe(true);

    expect(threadTaskDone._labels.has("references/pending")).toBe(false);
    expect(threadTaskDone._labels.has("references/reviewed")).toBe(true);
    expect(threadTaskDone._labels.has("GTD/Done")).toBe(true);
    expect(threadTaskDone._labels.has("GTD/Next-Action")).toBe(false);

    expect(threadStillOpen._labels.has("references/pending")).toBe(true);
    expect(threadStillOpen._labels.has("references/reviewed")).toBe(false);
  });

  test("ensureGtdTaskForThread enforces [GTD-Thread: <id>] idempotency and skips duplicates", () => {
    const insertedTasks: any[] = [];
    const openTasks: any[] = [];

    const { context } = loadGtdContext({
      Tasks: {
        Tasks: {
          list: () => ({ items: openTasks }),
          insert: (payload: any) => {
            const task = { id: "task_" + (insertedTasks.length + 1), ...payload };
            insertedTasks.push(task);
            openTasks.push(task);
            return task;
          },
        },
      },
    });

    const first = context.ensureGtdTaskForThread("thr_ref_1", "Reference: Alice", null, "SkillSurvey");
    expect(first.created).toBe(true);
    expect(insertedTasks.length).toBe(1);
    expect(insertedTasks[0].notes).toContain("[GTD-Thread: thr_ref_1]");

    const second = context.ensureGtdTaskForThread("thr_ref_1", "Reference: Alice", null, "SkillSurvey");
    expect(second.created).toBe(false);
    expect(insertedTasks.length).toBe(1);
  });

  test("matchSenderRule matches RUL-011 pipe-delimited reference domains with Auto-Archive=FALSE", () => {
    const { context } = loadGtdContext();

    const mockSS = {
      getSheetByName: (name: string) =>
        name === "Sender_Rules"
          ? {
              getLastRow: () => 4,
              getDataRange: () => ({
                getValues: () => [
                  ["GTD Control Plane — Sender Rules"],
                  [],
                  ["Rule ID", "Rule Name", "Match Field", "Match Operator", "Match Pattern", "Target GTD State", "Assigned Priority", "Auto-Archive", "Apply Label", "Rule Status", "Execution Notes"],
                  [
                    "RUL-011",
                    "Professional Reference Platforms",
                    "Sender Domain",
                    "CONTAINS",
                    "skillsurvey.com|crosschq.com|checkster.com|zincwork.com|xref.com|harver.com|sterlingcheck.com|hireright.com",
                    "GTD/Next-Action",
                    "Medium",
                    "FALSE",
                    "TRUE",
                    "Active",
                    "Promoted from 2026-W50 weekly review (AUD-2026W50-04); also apply references/pending (Label_113).",
                  ],
                ],
              }),
            }
          : null,
    };

    const rules = context.loadSenderRules(mockSS);
    expect(rules.length).toBe(1);

    const matched = context.matchSenderRule(
      {
        getFrom: () => "SkillSurvey <noreply@skillsurvey.com>",
        getSubject: () => "Reference request for Alex",
      },
      rules
    );

    expect(matched).not.toBeNull();
    expect(matched.ruleId).toBe("RUL-011");
    expect(matched.targetState).toBe("GTD/Next-Action");
    expect(matched.autoArchive).toBe(false);
  });

  test("findStalePendingReferences returns pending threads older than 3 days", () => {
    let capturedQuery = "";
    const { context } = loadGtdContext({
      GmailApp: {
        search: (q: string) => {
          capturedQuery = q;
          return [
            {
              getId: () => "thr_stale_1",
              getFirstMessageSubject: () => "Reference check for Jordan",
              getLastMessageDate: () => new Date("2026-12-08T14:00:00Z"),
            },
          ];
        },
      },
    });

    const stale = context.findStalePendingReferences(3);
    expect(capturedQuery).toBe('label:"references/pending" older_than:3d');
    expect(stale.length).toBe(1);
    expect(stale[0].threadId).toBe("thr_stale_1");
  });

  test("testGtdDryRun validates Control Plane tabs, PAID_SUBSCRIPTION_AUDIT_CADENCE, Gmail labels, and API key", () => {
    const { context } = loadGtdContext({
      SpreadsheetApp: {
        openById: () => ({
          getSheetByName: (name: string) => {
            if (name === "System_Config") {
              return {
                getDataRange: () => ({
                  getValues: () => [
                    ["SYSTEM_STATE_MACHINE", "ACTIVE"],
                    ["PAID_SUBSCRIPTION_AUDIT_CADENCE", "WEEKLY_THU_1600"],
                  ],
                }),
              };
            }
            return ["State_Ledger", "Sender_Rules", "Weekly_Log_Registry", "Subscription_Audit", "Paid_Subscription_Audit"].includes(name)
              ? {}
              : null;
          },
        }),
      },
      GmailApp: {
        getUserLabelByName: () => ({}),
      },
    });

    const report = context.testGtdDryRun();
    expect(report.ok).toBe(true);
    expect(report.missingTabs).toEqual([]);
    expect(report.missingLabels).toEqual([]);
    expect(report.apiKeyConfigured).toBe(true);
    expect(report.paidSubscriptionCadenceConfigured).toBe(true);
  });

  test("setupGtdTriggers installs daily 8:45, Thursday 16:00 paid subscription audit, Friday 15:00 subscription audit, and Sunday 18:00 weekly audit triggers", () => {
    const installed: any[] = [];
    const { context } = loadGtdContext({
      ScriptApp: {
        WeekDay: {
          THURSDAY: { _day: "THURSDAY" },
          FRIDAY: { _day: "FRIDAY" },
          SUNDAY: { _day: "SUNDAY" },
          MONDAY: { _day: "MONDAY" },
        },
        getProjectTriggers: () => [],
        newTrigger: (handler: string) => ({
          timeBased: () => ({
            everyDays: () => ({
              atHour: (h: number) => ({
                nearMinute: (m: number) => ({
                  create: () => {
                    installed.push({ handler, type: "daily", hour: h, minute: m });
                    return {};
                  },
                }),
              }),
            }),
            onWeekDay: (day: any) => ({
              atHour: (h: number) => ({
                create: () => {
                  installed.push({ handler, type: "weekly", day, hour: h });
                  return {};
                },
              }),
            }),
          }),
        }),
      },
    });

    context.setupGtdTriggers();
    expect(installed).toEqual([
      { handler: "runDailyGtdTriage", type: "daily", hour: 8, minute: 45 },
      { handler: "runWeeklyPaidSubscriptionAudit", type: "weekly", day: { _day: "THURSDAY" }, hour: 16 },
      { handler: "runWeeklySubscriptionAudit", type: "weekly", day: { _day: "FRIDAY" }, hour: 15 },
      { handler: "runWeeklyGtdAudit", type: "weekly", day: { _day: "SUNDAY" }, hour: 18 },
    ]);
  });

  test("parseSenderAddress and classifyListUnsubscribe parse RFC headers deterministically", () => {
    const { context } = loadGtdContext();
    const proto = "https" + "://";

    expect(context.parseSenderAddress('"Substack Digest" <News@Substack.com>')).toEqual({
      email: "news@substack.com",
      name: "Substack Digest",
    });
    expect(context.parseSenderAddress("deals@retail.test")).toEqual({
      email: "deals@retail.test",
      name: "deals@retail.test",
    });

    expect(
      context.classifyListUnsubscribe(
        "<" + proto + "localhost/unsub?id=1>, <mailto:unsub@localhost>",
        "List-Unsubscribe=One-Click"
      )
    ).toBe("One-Click POST");
    expect(context.classifyListUnsubscribe("<" + proto + "localhost/unsub>", "")).toBe("URL");
    expect(context.classifyListUnsubscribe("<mailto:unsub@localhost>", "")).toBe("Mailto");
    expect(context.classifyListUnsubscribe("", "")).toBeNull();
  });

});

// ---------------------------------------------------------------------------
// Subscription_Audit harness: an in-memory grid that behaves like an Apps Script
// Sheet (rows start at 7, below the row-6 header) and throws when a range
// extends past getMaxRows(), like the real service does. Cells hold what was written:
// getValues() drops a leading apostrophe (text marker) and returns a placeholder for
// formulas, and getFormulas() returns only cells that hold a formula, as Sheets does.
// ---------------------------------------------------------------------------
const SUBSCRIPTION_FIRST_DATA_ROW = 7;
const SUBSCRIPTION_COLS = 14;

function makeAuditSheet(initialRows: any[][], initialMaxRows = 1000) {
  const rows: any[][] = initialRows.map((r) => r.slice());
  const stats = {
    maxRows: initialMaxRows,
    insertRowsAfterCalls: [] as Array<[number, number]>,
    setValuesCalls: [] as Array<{ row: number; numRows: number }>,
  };

  const blankRow = () => new Array(SUBSCRIPTION_COLS).fill("");

  const sheet = {
    getLastRow: () => {
      for (let i = rows.length - 1; i >= 0; i--) {
        if ((rows[i] || []).some((c) => c !== "" && c !== null && c !== undefined)) {
          return SUBSCRIPTION_FIRST_DATA_ROW + i;
        }
      }
      return SUBSCRIPTION_FIRST_DATA_ROW - 1;
    },
    getMaxRows: () => stats.maxRows,
    insertRowsAfter: (afterPosition: number, howMany: number) => {
      stats.insertRowsAfterCalls.push([afterPosition, howMany]);
      stats.maxRows += howMany;
    },
    getRange: (row: number, col: number, numRows: number, numCols: number) => {
      if (row < 1 || numRows < 1 || row + numRows - 1 > stats.maxRows) {
        throw new Error(
          "Exception: The coordinates of the range are outside the dimensions of the sheet. (row " +
            row + ", rows " + numRows + ", maxRows " + stats.maxRows + ")"
        );
      }
      const readBlock = () => {
        const out: any[][] = [];
        for (let r = 0; r < numRows; r++) {
          const src = rows[row - SUBSCRIPTION_FIRST_DATA_ROW + r] || blankRow();
          out.push(src.slice(col - 1, col - 1 + numCols));
        }
        return out;
      };
      const isFormula = (c: any) => typeof c === "string" && c.charAt(0) === "=";
      return {
        getValues: () =>
          readBlock().map((r) =>
            r.map((c) => {
              if (isFormula(c)) return "#COMPUTED";
              if (typeof c === "string" && c.charAt(0) === "'") return c.slice(1);
              return c;
            })
          ),
        getFormulas: () => readBlock().map((r) => r.map((c) => (isFormula(c) ? c : ""))),
        setValues: (vals: any[][]) => {
          stats.setValuesCalls.push({ row, numRows: vals.length });
          for (let r = 0; r < vals.length; r++) {
            const idx = row - SUBSCRIPTION_FIRST_DATA_ROW + r;
            while (rows.length <= idx) rows.push(blankRow());
            const target = (rows[idx] = (rows[idx] || blankRow()).slice());
            for (let c = 0; c < vals[r]!.length; c++) {
              target[col - 1 + c] = vals[r]![c];
            }
          }
        },
      };
    },
  };

  return { sheet, rows, stats };
}

function makeSubscriptionSS(auditSheet: any, opts: { systemState?: string } = {}) {
  return {
    getSheetByName: (name: string) => {
      if (name === "System_Config") {
        return {
          getDataRange: () => ({
            getValues: () => [["SYSTEM_STATE_MACHINE", opts.systemState || "ACTIVE"]],
          }),
        };
      }
      if (name === "Sender_Rules") {
        return {
          getLastRow: () => 4,
          getDataRange: () => ({
            getValues: () => [
              ["GTD Control Plane — Sender Rules"],
              [],
              ["Rule ID", "Rule Name", "Match Field", "Match Operator", "Match Pattern", "Target GTD State", "Assigned Priority", "Auto-Archive", "Apply Label", "Rule Status", "Execution Notes"],
              ["RUL-001", "Nabu Casa Renewal Alerts", "Sender Email", "EQUALS", "support@nabucasa.com", "GTD/Scheduled", "Low", "TRUE", "TRUE", "Active", ""],
            ],
          }),
        };
      }
      if (name === "Subscription_Audit") return auditSheet;
      return null;
    },
  };
}

function makeSubscriptionMsg(opts: {
  from: string;
  subject: string;
  unread: boolean;
  date: string;
  unsub?: string;
  unsubPost?: string;
}) {
  return {
    getFrom: () => opts.from,
    getSubject: () => opts.subject,
    isUnread: () => opts.unread,
    getDate: () => new Date(opts.date),
    getHeader: (h: string) => {
      if (h === "List-Unsubscribe") return opts.unsub || "";
      if (h === "List-Unsubscribe-Post") return opts.unsubPost || "";
      return "";
    },
  };
}

/** Builds a thread whose messages are exposed via GmailApp.getMessagesForThreads (batched). */
function makeSubscriptionThread(messages: any[], labels: string[] = []) {
  return {
    _messages: messages,
    getLabels: () => labels.map((name) => ({ getName: () => name })),
    getMessages: () => messages,
  };
}

function makeGmailMock(threadsByOffset: (offset: number) => any[]) {
  const calls = { search: [] as Array<{ q: string; offset: number; max: number }>, getMessagesForThreads: 0 };
  const gmail = {
    search: (q: string, offset: number, max: number) => {
      calls.search.push({ q, offset, max });
      return threadsByOffset(offset);
    },
    getMessagesForThreads: (threads: any[]) => {
      calls.getMessagesForThreads++;
      return threads.map((t) => t._messages);
    },
  };
  return { gmail, calls };
}

/** Builds a pending row in Subscription_Audit column order (A..N). */
function auditRow(email: string, decision: string, overrides: Partial<Record<number, any>> = {}) {
  const row: any[] = [
    email,
    email.split("@")[0],
    "Newsletter",
    1,
    0,
    0,
    "Old subject",
    "URL",
    "None",
    "2026-12-01",
    "2026-12-08",
    decision,
    "",
    "",
  ];
  for (const [k, v] of Object.entries(overrides)) row[Number(k)] = v;
  return row;
}

describe("GTD runWeeklySubscriptionAudit (Subscription_Audit)", () => {
  test("aggregates 7d subscriptions, skips Keep/Unsubscribed, updates Pending in place, and flags Sender_Rules matches", () => {
    const proto = "https" + "://";
    const audit = makeAuditSheet([
      // Row 7: Keep sender (must be skipped)
      ["keep@newsletter.test", "Keep Digest", "Newsletter", 2, 0, 0, "Old issue", "URL", "None", "2026-12-01", "2026-12-08", "Keep", "2026-12-08", "Favorite newsletter"],
      // Row 8: Existing Pending sender (must update in place, preserving First Seen and Notes)
      ["promo@store.test", "Big Store", "Promotions / Marketing", 1, 1, 1, "Old Sale", "URL", "None", "2026-12-05", "2026-12-08", "Pending", "", "Watch volume"],
    ]);
    const sheetRows = audit.rows;

    const threads = [
      makeSubscriptionThread([
        makeSubscriptionMsg({
          from: "Keep Digest <keep@newsletter.test>",
          subject: "New issue",
          unread: false,
          date: "2026-12-14T10:00:00Z",
          unsub: "<" + proto + "localhost/keep-unsub>",
        }),
        makeSubscriptionMsg({
          from: "Big Store <promo@store.test>",
          subject: "50% off today",
          unread: true,
          date: "2026-12-14T12:00:00Z",
          unsub: "<" + proto + "localhost/store-unsub>",
          unsubPost: "List-Unsubscribe=One-Click",
        }),
        makeSubscriptionMsg({
          from: "Big Store <promo@store.test>",
          subject: "Flash sale reminder",
          unread: false,
          date: "2026-12-15T09:00:00Z",
          unsub: "<" + proto + "localhost/store-unsub>",
          unsubPost: "List-Unsubscribe=One-Click",
        }),
        makeSubscriptionMsg({
          from: "Nabu Casa <support@nabucasa.com>",
          subject: "Monthly update",
          unread: true,
          date: "2026-12-15T11:00:00Z",
          unsub: "<" + proto + "localhost/nabucasa-unsub>",
        }),
        // Non-subscription personal email (no List-Unsubscribe header)
        makeSubscriptionMsg({
          from: "Friend <friend@personal.test>",
          subject: "Lunch?",
          unread: true,
          date: "2026-12-15T12:00:00Z",
        }),
      ]),
    ];

    const { gmail } = makeGmailMock((offset) => (offset === 0 ? threads : []));
    const { context } = loadGtdContext({
      SpreadsheetApp: { openById: () => makeSubscriptionSS(audit.sheet) },
      GmailApp: gmail,
    });

    const res = context.runWeeklySubscriptionAudit();
    expect(res.status).toBe("SUCCESS");
    expect(res.scannedThreads).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.updated).toBe(1);
    expect(res.inserted).toBe(1);
    expect(res.budgetExpired).toBe(false);

    // Row 7 (Keep) untouched
    expect(sheetRows[0]![11]).toBe("Keep");
    expect(sheetRows[0]![3]).toBe(2);

    // Row 8 (Pending) updated in place with 2 emails, 1 unread (0.5), latest subject, preserved First Seen & Notes
    expect(sheetRows[1]![0]).toBe("promo@store.test");
    expect(sheetRows[1]![3]).toBe(2);
    expect(sheetRows[1]![4]).toBe(1);
    expect(sheetRows[1]![5]).toBe(0.5);
    expect(sheetRows[1]![6]).toBe("Flash sale reminder");
    expect(sheetRows[1]![7]).toBe("One-Click POST");
    expect(sheetRows[1]![9]).toBe("2026-12-05");
    expect(sheetRows[1]![11]).toBe("Pending");
    expect(sheetRows[1]![13]).toBe("Watch volume");

    // Row 9 (New sender matching RUL-001) inserted as Pending with Sender_Rules Match flagged
    expect(sheetRows[2]![0]).toBe("support@nabucasa.com");
    expect(sheetRows[2]![8]).toBe("RUL-001 (Nabu Casa Renewal Alerts)");
    expect(sheetRows[2]![11]).toBe("Pending");
  });

  test("expands the Subscription_Audit grid with insertRowsAfter before appending past getMaxRows() (#15, #17)", () => {
    const proto = "https" + "://";
    // Header at row 6 + two data rows => grid is exactly full at maxRows = 8.
    const audit = makeAuditSheet(
      [auditRow("keep@newsletter.test", "Keep"), auditRow("gone@list.test", "Unsubscribed")],
      8
    );

    const newSenders = ["a@one.test", "b@two.test", "c@three.test"];
    const threads = [
      makeSubscriptionThread(
        newSenders.map((email, i) =>
          makeSubscriptionMsg({
            from: "Sender " + i + " <" + email + ">",
            subject: "Issue " + i,
            unread: i % 2 === 0,
            date: "2026-12-1" + (i + 1) + "T10:00:00Z",
            unsub: "<" + proto + "localhost/unsub-" + i + ">",
          })
        )
      ),
    ];

    const { gmail } = makeGmailMock((offset) => (offset === 0 ? threads : []));
    const { context } = loadGtdContext({
      SpreadsheetApp: { openById: () => makeSubscriptionSS(audit.sheet) },
      GmailApp: gmail,
    });

    const res = context.runWeeklySubscriptionAudit();
    expect(res.status).toBe("SUCCESS");
    expect(res.inserted).toBe(3);

    // Rows 9..11 needed; grid had 8 => insert 3 rows after row 8 before writing.
    expect(audit.stats.insertRowsAfterCalls).toEqual([[8, 3]]);
    expect(audit.stats.maxRows).toBe(11);
    expect(audit.rows.slice(2).map((r) => r[0])).toEqual(newSenders);
    expect(audit.rows.slice(2).every((r) => r[11] === "Pending")).toBe(true);
  });

  test("does not insert rows when the Subscription_Audit grid already has capacity", () => {
    const proto = "https" + "://";
    const audit = makeAuditSheet([], 50);
    const threads = [
      makeSubscriptionThread([
        makeSubscriptionMsg({
          from: "Digest <digest@news.test>",
          subject: "Weekly digest",
          unread: true,
          date: "2026-12-14T10:00:00Z",
          unsub: "<" + proto + "localhost/unsub>",
        }),
      ]),
    ];
    const { gmail } = makeGmailMock((offset) => (offset === 0 ? threads : []));
    const { context } = loadGtdContext({
      SpreadsheetApp: { openById: () => makeSubscriptionSS(audit.sheet) },
      GmailApp: gmail,
    });

    const res = context.runWeeklySubscriptionAudit();
    expect(res.inserted).toBe(1);
    expect(audit.stats.insertRowsAfterCalls).toEqual([]);
    expect(audit.rows[0]![0]).toBe("digest@news.test");
  });
  test("batches Gmail reads with getMessagesForThreads and Pending row updates into one setValues (#16)", () => {
    const proto = "https" + "://";
    const audit = makeAuditSheet([
      auditRow("alpha@news.test", "Pending"), // row 7: updated
      auditRow("keep@news.test", "Keep", { 13: "Do not touch" }), // row 8: skipped, sits between updates
      auditRow("beta@news.test", "Pending", { 13: "Beta notes" }), // row 9: updated
      auditRow("gamma@news.test", "Pending"), // row 10: updated
    ]);

    const msg = (email: string, subject: string, date: string) =>
      makeSubscriptionMsg({ from: "N <" + email + ">", subject, unread: true, date, unsub: "<" + proto + "localhost/u>" });

    const noPerThreadReads = (messages: any[]) => {
      const t = makeSubscriptionThread(messages);
      t.getMessages = () => {
        throw new Error("thread.getMessages() must not be called; use GmailApp.getMessagesForThreads");
      };
      return t;
    };

    const threads = [
      noPerThreadReads([msg("alpha@news.test", "Alpha 2", "2026-12-14T10:00:00Z")]),
      noPerThreadReads([msg("keep@news.test", "Keep 2", "2026-12-14T11:00:00Z")]),
      noPerThreadReads([msg("beta@news.test", "Beta 2", "2026-12-14T12:00:00Z")]),
      noPerThreadReads([msg("gamma@news.test", "Gamma 2", "2026-12-14T13:00:00Z")]),
    ];

    const { gmail, calls } = makeGmailMock((offset) => (offset === 0 ? threads : []));
    const { context } = loadGtdContext({
      SpreadsheetApp: { openById: () => makeSubscriptionSS(audit.sheet) },
      GmailApp: gmail,
    });

    const res = context.runWeeklySubscriptionAudit();
    expect(res.status).toBe("SUCCESS");
    expect(res.updated).toBe(3);
    expect(res.skipped).toBe(1);
    expect(res.inserted).toBe(0);

    // One page (4 < batch size 100) => one search and one batched message read.
    expect(calls.search.length).toBe(1);
    expect(calls.getMessagesForThreads).toBe(1);

    // All three in-place updates land in a single write spanning rows 7..10.
    expect(audit.stats.setValuesCalls).toEqual([{ row: 7, numRows: 4 }]);
    expect(audit.rows.map((r) => r[6])).toEqual(["Alpha 2", "Old subject", "Beta 2", "Gamma 2"]);

    // The skipped Keep row inside the span is written back unchanged.
    expect(audit.rows[1]).toEqual(auditRow("keep@news.test", "Keep", { 13: "Do not touch" }));
    expect(audit.rows[2]![13]).toBe("Beta notes");
  });

  test("exits early without scanning Gmail or writing when SYSTEM_STATE_MACHINE is PAUSED (#16)", () => {
    const audit = makeAuditSheet([auditRow("alpha@news.test", "Pending")]);
    const { gmail, calls } = makeGmailMock(() => {
      throw new Error("GmailApp.search must not be called while PAUSED");
    });
    const { context, logs } = loadGtdContext({
      SpreadsheetApp: { openById: () => makeSubscriptionSS(audit.sheet, { systemState: "PAUSED" }) },
      GmailApp: gmail,
    });

    const res = context.runWeeklySubscriptionAudit();
    expect(res.status).toBe("PAUSED");
    expect(calls.search.length).toBe(0);
    expect(calls.getMessagesForThreads).toBe(0);
    expect(audit.stats.setValuesCalls).toEqual([]);
    expect(audit.stats.insertRowsAfterCalls).toEqual([]);
    expect(logs.some((l) => l.includes("paused"))).toBe(true);
  });

  test("stops scanning when isBudgetExpired_() trips mid-run and still persists partial results (#16)", () => {
    const proto = "https" + "://";
    const audit = makeAuditSheet([]);
    const threadFor = (email: string) =>
      makeSubscriptionThread([
        makeSubscriptionMsg({
          from: "N <" + email + ">",
          subject: "Hi " + email,
          unread: false,
          date: "2026-12-14T10:00:00Z",
          unsub: "<" + proto + "localhost/u>",
        }),
      ]);
    const threads = [threadFor("one@a.test"), threadFor("two@b.test"), threadFor("three@c.test")];

    const { gmail, calls } = makeGmailMock((offset) => (offset === 0 ? threads : []));
    const { context, logs } = loadGtdContext({
      SpreadsheetApp: { openById: () => makeSubscriptionSS(audit.sheet) },
      GmailApp: gmail,
    });

    // Budget checks: #1 page guard, #2 thread 1, #3 thread 2, #4 thread 3 => expired.
    let checks = 0;
    context.Harness.createExecutionBudget = () => ({ isTimeExpiring: () => ++checks > 3 });

    const res = context.runWeeklySubscriptionAudit();
    expect(res.status).toBe("SUCCESS");
    expect(res.scannedThreads).toBe(2);
    expect(res.budgetExpired).toBe(true);
    expect(res.inserted).toBe(2);
    expect(calls.search.length).toBe(1);
    expect(audit.rows.map((r) => r[0])).toEqual(["one@a.test", "two@b.test"]);
    expect(logs.some((l) => l.includes("[BUDGET]"))).toBe(true);
  });

  test("preserves an existing Unsubscribe decision, decision date, and notes on re-scan (#16)", () => {
    const proto = "https" + "://";
    const audit = makeAuditSheet([
      auditRow("loud@promo.test", "Unsubscribe", {
        3: 4,
        9: "2026-11-20",
        12: "2026-12-12",
        13: "Chat report 2026-W50",
      }),
    ]);

    const threads = [
      makeSubscriptionThread([
        makeSubscriptionMsg({
          from: "Loud Promo <loud@promo.test>",
          subject: "Still here",
          unread: true,
          date: "2026-12-16T10:00:00Z",
          unsub: "<" + proto + "localhost/u>",
        }),
      ]),
    ];

    const { gmail } = makeGmailMock((offset) => (offset === 0 ? threads : []));
    const { context } = loadGtdContext({
      SpreadsheetApp: { openById: () => makeSubscriptionSS(audit.sheet) },
      GmailApp: gmail,
    });

    const res = context.runWeeklySubscriptionAudit();
    expect(res.updated).toBe(1);
    expect(res.inserted).toBe(0);
    expect(res.skipped).toBe(0);

    // Still one row: refreshed counts/subject, decision fields untouched.
    expect(audit.rows.length).toBe(1);
    const row = audit.rows[0]!;
    expect(row[0]).toBe("loud@promo.test");
    expect(row[3]).toBe(1);
    expect(row[6]).toBe("Still here");
    expect(row[9]).toBe("2026-11-20");
    expect(row[11]).toBe("Unsubscribe");
    expect(row[12]).toBe("2026-12-12");
    expect(row[13]).toBe("Chat report 2026-W50");
  });
  test("keeps sanitized text and formulas in untouched rows inside the batched update span as text (no formula injection)", () => {
    const proto = "https" + "://";
    const injected = "=IMPORTXML(\"" + proto + "evil.test\",\"//a\")";
    const audit = makeAuditSheet([
      auditRow("alpha@news.test", "Pending"), // row 7: updated
      // row 8: skipped Keep row whose subject was stored sanitized, plus a sheet formula in Notes
      auditRow("keep@news.test", "Keep", { 6: "'" + injected, 1: "'+Plus Sender", 13: "=LEN(G8)" }),
      auditRow("beta@news.test", "Pending"), // row 9: updated
    ]);

    const msg = (email: string, subject: string) =>
      makeSubscriptionMsg({ from: "N <" + email + ">", subject, unread: true, date: "2026-12-14T10:00:00Z", unsub: "<" + proto + "localhost/u>" });
    const threads = [
      makeSubscriptionThread([msg("alpha@news.test", "Alpha 2")]),
      makeSubscriptionThread([msg("keep@news.test", "Keep 2")]),
      makeSubscriptionThread([msg("beta@news.test", "-Beta minus")]),
    ];

    const { gmail } = makeGmailMock((offset) => (offset === 0 ? threads : []));
    const { context } = loadGtdContext({
      SpreadsheetApp: { openById: () => makeSubscriptionSS(audit.sheet) },
      GmailApp: gmail,
    });

    const res = context.runWeeklySubscriptionAudit();
    expect(res.updated).toBe(2);
    expect(audit.stats.setValuesCalls).toEqual([{ row: 7, numRows: 3 }]);

    // The untouched row keeps its apostrophe text markers and its real formula.
    expect(audit.rows[1]![6]).toBe("'" + injected);
    expect(audit.rows[1]![1]).toBe("'+Plus Sender");
    expect(audit.rows[1]![13]).toBe("=LEN(G8)");
    // Updated rows are sanitized once, not twice.
    expect(audit.rows[2]![6]).toBe("'-Beta minus");
    expect(audit.rows[0]![6]).toBe("Alpha 2");
  });

  describe("Run_Telemetry (Automation_Control_Plane) (#14)", () => {
    const AUTOMATION_CONTROL_PLANE_ID = "13XUywbF6EFQRCsFqTXvP9UzuSM-6601XDoM8FbG43G8";
    const GTD_CONTROL_PLANE_ID = "1g8rKl7G2ruW5NEHtD7gGEOy64dhs1nmcCyvO7q7v-Yk";

    function makeTelemetrySheet(headerRow?: any[]) {
      const defaultHeader = ["Run Timestamp", "Pipeline Name", "Execution Engine", "Run Status", "Items Processed", "Items Queued / Flagged", "Tokens / Model Used", "Errors", "Output Link", "Run Summary"];
      const header = headerRow || defaultHeader;
      const rows: any[][] = [header];
      let maxRows = 1;
      const sheet = {
        getLastRow: () => rows.length,
        getLastColumn: () => header.length,
        getMaxRows: () => maxRows,
        insertRowsAfter: (_after: number, n: number) => {
          maxRows += n;
        },
        getMaxColumns: () => Math.max(10, header.length),
        insertColumnsAfter: () => {},
        getRange: (row: number, col: number, numRows: number, numCols: number) => {
          if (row + numRows - 1 > maxRows) throw new Error("Run_Telemetry range out of bounds");
          return {
            getValues: () => rows.slice(row - 1, row - 1 + numRows).map((r) => r.slice(col - 1, col - 1 + numCols)),
            setValues: (vals: any[][]) => {
              vals.forEach((v, i) => (rows[row - 1 + i] = v));
            },
          };
        },
      };
      return { sheet, rows };
    }

    function openByIdRouter(gtdSS: any, telemetrySheet: any, opts: { failControlPlane?: boolean } = {}) {
      const opened: string[] = [];
      const openById = (id: string) => {
        opened.push(id);
        if (id === AUTOMATION_CONTROL_PLANE_ID) {
          if (opts.failControlPlane) throw new Error("Service Spreadsheets timed out");
          return { getSheetByName: (n: string) => (n === "Run_Telemetry" ? telemetrySheet : null) };
        }
        if (id === GTD_CONTROL_PLANE_ID) return gtdSS;
        throw new Error("Unexpected spreadsheet id " + id);
      };
      return { openById, opened };
    }

    const proto = "https" + "://";
    const subscriptionThreads = () => [
      makeSubscriptionThread([
        makeSubscriptionMsg({
          from: "Digest <digest@news.test>",
          subject: "Weekly digest",
          unread: true,
          date: "2026-12-14T10:00:00Z",
          unsub: "<" + proto + "localhost/u>",
        }),
        makeSubscriptionMsg({
          from: "Nabu Casa <support@nabucasa.com>",
          subject: "Monthly update",
          unread: false,
          date: "2026-12-15T10:00:00Z",
          unsub: "<" + proto + "localhost/n>",
        }),
        makeSubscriptionMsg({
          from: "Old List <old@list.test>",
          subject: "Still sending",
          unread: false,
          date: "2026-12-15T11:00:00Z",
          unsub: "<" + proto + "localhost/o>",
        }),
      ]),
    ];

    test("appends a SUCCESS row with counts, 0 / N/A tokens, and the Subscription_Audit link", () => {
      const audit = makeAuditSheet([auditRow("old@list.test", "Unsubscribe")]);
      (audit.sheet as any).getSheetId = () => 424242;
      const telemetry = makeTelemetrySheet();
      const router = openByIdRouter(makeSubscriptionSS(audit.sheet), telemetry.sheet);
      const { gmail } = makeGmailMock((offset) => (offset === 0 ? subscriptionThreads() : []));
      const { context } = loadGtdContext({ SpreadsheetApp: { openById: router.openById }, GmailApp: gmail });

      const res = context.runWeeklySubscriptionAudit();
      expect(res.status).toBe("SUCCESS");
      expect(res.inserted).toBe(2);
      expect(res.updated).toBe(1);
      expect(res.pendingQueued).toBe(2);
      expect(res.ruleFlagged).toBe(1);

      expect(router.opened).toContain(AUTOMATION_CONTROL_PLANE_ID);
      expect(telemetry.rows.length).toBe(2);
      const row = telemetry.rows[1]!;
      expect(row.length).toBe(10);
      expect(Number.isNaN(Date.parse(row[0]))).toBe(false);
      expect(row.slice(1, 8)).toEqual([
        "GTD-State-Machine-Automation",
        "Apps Script",
        "SUCCESS",
        1, // threads scanned
        2, // new Pending rows queued for the Tier 2 review (Unsubscribe row is not re-queued)
        "0 / N/A",
        "",
      ]);
      expect(row[8]).toBe(proto + "docs.google.com/spreadsheets/d/" + GTD_CONTROL_PLANE_ID + "/edit#gid=424242");
      expect(row[9]).toContain("Scanned 1 threads; 3 subscription senders (2 inserted, 1 updated, 0 skipped)");
      expect(row[9]).toContain("1 Sender_Rules matches");
    });

    test("logs a [WARN] and still completes the audit when Automation_Control_Plane is unavailable", () => {
      const audit = makeAuditSheet([]);
      const telemetry = makeTelemetrySheet();
      const router = openByIdRouter(makeSubscriptionSS(audit.sheet), telemetry.sheet, { failControlPlane: true });
      const { gmail } = makeGmailMock((offset) => (offset === 0 ? subscriptionThreads() : []));
      const { context, logs } = loadGtdContext({ SpreadsheetApp: { openById: router.openById }, GmailApp: gmail });

      const res = context.runWeeklySubscriptionAudit();
      expect(res.status).toBe("SUCCESS");
      expect(res.inserted).toBe(3);
      expect(audit.rows.length).toBe(3);
      expect(telemetry.rows.length).toBe(1);
      expect(logs.some((l) => l.includes("[WARN]") && l.includes("logRunTelemetry") && l.includes("timed out"))).toBe(true);
    });

    test("aligns Run_Telemetry row under Run Timestamp header when Column A is a leading spacer", () => {
      const audit = makeAuditSheet([]);
      const telemetry = makeTelemetrySheet([
        "",
        "Run Timestamp",
        "Pipeline Name",
        "Execution Engine",
        "Run Status",
        "Items Processed",
        "Items Queued / Flagged",
        "Tokens / Model Used",
        "Errors",
        "Output Link",
        "Run Summary",
      ]);
      const router = openByIdRouter(makeSubscriptionSS(audit.sheet), telemetry.sheet);
      const { gmail } = makeGmailMock((offset) => (offset === 0 ? subscriptionThreads() : []));
      const { context } = loadGtdContext({ SpreadsheetApp: { openById: router.openById }, GmailApp: gmail });

      const res = context.runWeeklySubscriptionAudit();
      expect(res.status).toBe("SUCCESS");
      expect(telemetry.rows.length).toBe(2);
      const row = telemetry.rows[1]!;
      expect(row.length).toBe(11);
      expect(row[0]).toBe("");
      expect(Number.isNaN(Date.parse(row[1]))).toBe(false);
      expect(row.slice(2, 5)).toEqual(["GTD-State-Machine-Automation", "Apps Script", "SUCCESS"]);
    });

    test("records PARTIAL when the execution budget expires mid-run", () => {
      const audit = makeAuditSheet([]);
      const telemetry = makeTelemetrySheet();
      const router = openByIdRouter(makeSubscriptionSS(audit.sheet), telemetry.sheet);
      const { gmail } = makeGmailMock((offset) => (offset === 0 ? subscriptionThreads() : []));
      const { context } = loadGtdContext({ SpreadsheetApp: { openById: router.openById }, GmailApp: gmail });
      context.Harness.createExecutionBudget = () => ({ isTimeExpiring: () => true });

      const res = context.runWeeklySubscriptionAudit();
      expect(res.budgetExpired).toBe(true);
      expect(telemetry.rows[1]![3]).toBe("PARTIAL");
      expect(telemetry.rows[1]![4]).toBe(0);
      expect(telemetry.rows[1]![9]).toContain("stopped early at execution budget");
    });

    test("records PAUSED when SYSTEM_STATE_MACHINE is not ACTIVE", () => {
      const audit = makeAuditSheet([]);
      const telemetry = makeTelemetrySheet();
      const router = openByIdRouter(makeSubscriptionSS(audit.sheet, { systemState: "PAUSED" }), telemetry.sheet);
      const { gmail } = makeGmailMock(() => []);
      const { context } = loadGtdContext({ SpreadsheetApp: { openById: router.openById }, GmailApp: gmail });

      expect(context.runWeeklySubscriptionAudit().status).toBe("PAUSED");
      expect(telemetry.rows.length).toBe(2);
      expect(telemetry.rows[1]!.slice(1, 8)).toEqual([
        "GTD-State-Machine-Automation",
        "Apps Script",
        "PAUSED",
        0,
        0,
        "0 / N/A",
        "",
      ]);
    });

    test("records FAILED with the error, raises the task alert, and rethrows", () => {
      const telemetry = makeTelemetrySheet();
      const gtdSS = makeSubscriptionSS(null); // Subscription_Audit tab missing
      const router = openByIdRouter(gtdSS, telemetry.sheet);
      const alerts: any[] = [];
      const { gmail } = makeGmailMock(() => []);
      const { context } = loadGtdContext({
        SpreadsheetApp: { openById: router.openById },
        GmailApp: gmail,
        Tasks: {
          newTask: () => ({}),
          Tasks: {
            insert: (task: any) => {
              alerts.push(task);
              return task;
            },
          },
        },
      });

      expect(() => context.runWeeklySubscriptionAudit()).toThrow("Missing tab: Subscription_Audit");
      expect(alerts.length).toBe(1);
      expect(alerts[0].title).toBe("URGENT: GTD Subscription Audit Failure");
      expect(telemetry.rows.length).toBe(2);
      expect(telemetry.rows[1]![3]).toBe("FAILED");
      expect(telemetry.rows[1]![7]).toBe("Missing tab: Subscription_Audit");
      expect(telemetry.rows[1]![8]).toBe(proto + "docs.google.com/spreadsheets/d/" + GTD_CONTROL_PLANE_ID + "/edit");
    });
  });

  describe("Issue #1 gaps: extraction fallback, Calendar sync & weekly log rotation", () => {
    test("ensureGtdCalendarEventForThread deduplicates on privateExtendedProperty gtdThreadId", () => {
      const inserted: any[] = [];
      const existingByQuery: Record<string, any[]> = {};
      const { context } = loadGtdContext({
        Calendar: {
          Events: {
            list: (_calId: string, opts: any) => ({
              items: existingByQuery[opts.privateExtendedProperty] || [],
            }),
            insert: (ev: any) => {
              inserted.push(ev);
              existingByQuery[`gtdThreadId=${ev.extendedProperties.private.gtdThreadId}`] = [ev];
              return ev;
            },
          },
        },
      });

      const first = context.ensureGtdCalendarEventForThread(
        "thr-123",
        "Design Review",
        "2026-12-26T15:00:00Z",
        "2026-12-26T15:30:00Z",
        "From: alice@example.com",
      );
      const second = context.ensureGtdCalendarEventForThread(
        "thr-123",
        "Design Review",
        "2026-12-26T15:00:00Z",
        "2026-12-26T15:30:00Z",
        "From: alice@example.com",
      );
      expect(inserted.length).toBe(1);
      expect(first.extendedProperties.private.gtdThreadId).toBe("thr-123");
      expect(second.extendedProperties.private.gtdThreadId).toBe("thr-123");
    });

    test("ensureWeeklyLogSheet creates GTD_Log_YYYY-Www and registers in Weekly_Log_Registry", () => {
      const registryRows: any[][] = [["Week", "Name", "ID", "URL", "Created"]];
      const createdTabs: Record<string, any[][]> = {};
      let movedToFolderId: string | null = null;
      const makeWritableTab = (rows: any[][]) => ({
        getLastRow: () => rows.length,
        getMaxRows: () => 50,
        getMaxColumns: () => 20,
        insertRowsAfter: () => {},
        insertColumnsAfter: () => {},
        getRange: (_r: number, _c: number, _nr: number, _nc: number) => ({
          setNumberFormat: () => {},
          getValues: () => rows.slice(1),
          setValues: (vals: any[][]) => {
            for (const row of vals) rows.push(row);
          },
        }),
      });
      const registrySheet = makeWritableTab(registryRows);
      const parentSS = {
        getSheetByName: (name: string) => (name === "Weekly_Log_Registry" ? registrySheet : null),
      };
      const fakeLogSS = {
        getId: () => "new-log-id",
        getUrl: () => "https://docs.google.com/spreadsheets/d/new-log-id/edit",
        getSheetByName: (name: string) => (createdTabs[name] ? makeWritableTab(createdTabs[name]!) : null),
        insertSheet: (name: string) => {
          createdTabs[name] = [];
          return makeWritableTab(createdTabs[name]!);
        },
      };
      const { context } = loadGtdContext({
        SpreadsheetApp: { create: () => fakeLogSS },
        DriveApp: {
          getFileById: () => ({ moveTo: (f: any) => { movedToFolderId = f.id; } }),
          getFolderById: (id: string) => ({ id }),
        },
      });
      const configMap: Record<string, string> = {};
      const out = context.ensureWeeklyLogSheet(parentSS, configMap);
      expect(out.getId()).toBe("new-log-id");
      expect(configMap.CURRENT_WEEK_LOG_SHEET_ID).toBe("new-log-id");
      expect(configMap.CURRENT_WEEK_ID).toMatch(/^\d{4}-W\d{2}$/);
      expect(createdTabs.Execution_Log?.length).toBe(1);
      expect(createdTabs.State_Transitions?.length).toBe(1);
      expect(movedToFolderId).toBeTruthy();
      expect(registryRows.length).toBe(2);
      expect(registryRows[1]![1]).toMatch(/^GTD_Log_\d{4}-W\d{2}$/);
    });

    test("processInboxThread_ delegates fallback extraction to real SparkCore.GeminiFleet.callGeminiAPI", () => {
      const insertedEvents: any[] = [];
      let fleetFetchOpts: any = null;
      const { context } = loadGtdContext({
        UrlFetchApp: createUrlFetchAppMock((url, opts) => {
          if (url.includes("/v1beta/decisions")) {
            return createHttpResponse(200, {
              answers: {
                gtd_state: {
                  type: "choice",
                  choice: "next_action",
                  confidence: 0.55,
                  probabilities: { next_action: 0.55 },
                },
              },
            });
          }
          if (url.includes(":generateContent")) {
            fleetFetchOpts = opts;
            return createGeminiCandidateResponse({
              gtd_state: "scheduled",
              requires_google_task: false,
              requires_calendar_event: true,
              event_title: "Kickoff Call",
              event_start: "2026-12-27T16:00:00Z",
              event_end: "2026-12-27T16:30:00Z",
            });
          }
          return createHttpResponse(200, { models: [] });
        }),
        GmailApp: {
          getUserLabelByName: (name: string) => ({ getName: () => name }),
          createLabel: (name: string) => ({ getName: () => name }),
          getMessagesForThreads: (threads: any[]) => threads.map((t) => t.getMessages()),
        },
        Calendar: {
          Events: {
            list: () => ({ items: [] }),
            insert: (ev: any) => {
              insertedEvents.push(ev);
              return ev;
            },
          },
        },
      });
      const fakeThread = {
        getId: () => "thr-fallback-1",
        getMessages: () => [{ getSubject: () => "Kickoff Call", getFrom: () => "bob@example.com", getPlainBody: () => "Let's meet tomorrow" }],
        getLabels: () => [],
        addLabel: () => {},
        removeLabel: () => {},
        moveToArchive: () => {},
      };
      const result = context.processInboxThread_(fakeThread, [], "test-key", { CONFIDENCE_THRESHOLD: "0.85" });
      expect(fleetFetchOpts).toBeTruthy();
      expect(fleetFetchOpts.headers["x-goog-api-key"]).toBe("test-key");
      const sentPayload = JSON.parse(fleetFetchOpts.payload);
      expect(Array.isArray(sentPayload.contents)).toBe(true);
      expect(result.executionRow[4]).toBe("Extraction_Fallback");
      expect(result.executionRow[8]).toBe("GTD/Scheduled");
      expect(insertedEvents.length).toBe(1);
    });
  });

  describe("Paid_Subscription_Audit (runWeeklyPaidSubscriptionAudit) (#32)", () => {
    function makePaidSS(paidSheet: any, opts: { systemState?: string } = {}) {
      return {
        getSheetByName: (name: string) => {
          if (name === "System_Config") {
            return {
              getDataRange: () => ({
                getValues: () => [
                  ["SYSTEM_STATE_MACHINE", opts.systemState || "ACTIVE"],
                  ["PAID_SUBSCRIPTION_AUDIT_CADENCE", "WEEKLY_THU_1600"],
                ],
              }),
            };
          }
          if (name === "Sender_Rules") {
            return {
              getLastRow: () => 4,
              getDataRange: () => ({
                getValues: () => [
                  ["Header"],
                  [],
                  ["Rule ID", "Rule Name", "Match Field", "Match Operator", "Match Pattern", "Target GTD State", "Assigned Priority", "Auto-Archive", "Apply Label", "Rule Status", "Execution Notes"],
                  ["RUL-001", "Nabu Casa Renewal Alerts", "Sender Email", "EQUALS", "support@nabucasa.com", "GTD/Scheduled", "Low", "TRUE", "TRUE", "Active", ""],
                ],
              }),
            };
          }
          if (name === "Paid_Subscription_Audit") return paidSheet;
          return null;
        },
      };
    }

    function makePaidMsg(opts: { from: string; subject: string; body?: string; date?: string }) {
      return {
        getFrom: () => opts.from,
        getSubject: () => opts.subject,
        getPlainBody: () => opts.body || "",
        getDate: () => new Date(opts.date || "2026-12-24T15:00:00Z"),
      };
    }

    test("classifies paid subscription signals and excludes shipping, Zelle, utility, one-time retail, and unpaid newsletters", () => {
      const { context } = loadGtdContext();
      expect(context.classifyPaidSubscriptionSignal_("Your monthly subscription receipt", "Charged $15.99", "billing@saas.test", "SaaS")).toMatchObject({
        signal: "Recurring Receipt",
        amount: "$15.99",
        billingCycle: "Monthly",
      });
      expect(context.classifyPaidSubscriptionSignal_("Upcoming renewal reminder", "Your plan renews on Jan 1 for $120.00/yr", "support@cloud.test", "Cloud")).toMatchObject({
        signal: "Upcoming Renewal",
        amount: "$120.00",
        billingCycle: "Annual",
      });
      expect(context.classifyPaidSubscriptionSignal_("Important: price increase", "New price will be $22.99/mo", "billing@stream.test", "Stream")).toMatchObject({
        signal: "Price Increase",
        amount: "$22.99",
        billingCycle: "Monthly",
      });
      expect(context.classifyPaidSubscriptionSignal_("Your free trial is ending soon", "Converted to paid $9.99/mo", "hello@app.test", "App")).toMatchObject({
        signal: "Trial Expiring",
      });

      // Exclusions
      expect(context.classifyPaidSubscriptionSignal_("Your package has shipped", "Tracking number 123", "ship@store.test", "Store")).toBeNull();
      expect(context.classifyPaidSubscriptionSignal_("Zelle payment received", "Funds transfer from Bob", "alerts@bank.test", "Bank")).toBeNull();
      expect(context.classifyPaidSubscriptionSignal_("Your electric bill is ready", "Utility bill $80.00", "billing@power.test", "Power")).toBeNull();
      expect(context.classifyPaidSubscriptionSignal_("Order confirmation #12345", "Receipt for your order has been placed", "orders@shop.test", "Shop")).toBeNull();
      expect(context.classifyPaidSubscriptionSignal_("Weekly Substack digest", "Top stories this week", "news@substack.test", "Substack")).toBeNull();
    });

    test("deduplicates, re-surfaces Keep/Canceled on Price Increase or Upcoming Renewal, updates Pending, and uses batchAppendRows", () => {
      const audit = makeAuditSheet([
        ["keep@cloud.test", "Cloud Keep", "Recurring Receipt", "$10.00", "Monthly", 1, "Old", "2026-12-01", "None", "2026-11-01", "2026-12-01", "Keep", "2026-12-01", "Keep forever"],
        ["canceled@stream.test", "Stream", "Recurring Receipt", "$15.00", "Monthly", 1, "Old", "2026-12-01", "None", "2026-10-01", "2026-12-01", "Canceled", "2026-12-01", "Old cancel"],
        ["pending@app.test", "App", "Recurring Receipt", "$5.00", "Monthly", 1, "Old app", "2026-12-10", "None", "2026-12-10", "2026-12-10", "Pending", "", "Watch this"],
      ]);

      const threads = [
        makeSubscriptionThread([
          makePaidMsg({ from: "Cloud Keep <keep@cloud.test>", subject: "Subscription receipt", body: "Charged $10.00 monthly" }),
          makePaidMsg({ from: "Stream <canceled@stream.test>", subject: "Price increase notice", body: "Your subscription price is increasing from $15.00 to $19.99/mo" }),
          makePaidMsg({ from: "App <pending@app.test>", subject: "=HYPERLINK(\"x\") receipt", body: "Monthly charge $5.00" }),
          makePaidMsg({ from: "Nabu Casa <support@nabucasa.com>", subject: "Upcoming renewal for Home Assistant", body: "Your annual subscription renews on Jan 1 for $65.00" }),
        ]),
      ];

      const { gmail, calls } = makeGmailMock((offset) => (offset === 0 ? threads : []));
      const { context } = loadGtdContext({
        SpreadsheetApp: { openById: () => makePaidSS(audit.sheet) },
        GmailApp: gmail,
      });

      const batchAppendCalls: any[][] = [];
      const origBatchAppend = context.SparkCore.SheetKit.batchAppendRows;
      context.SparkCore.SheetKit.batchAppendRows = (sheet: any, rows: any[][]) => {
        batchAppendCalls.push(rows);
        return origBatchAppend(sheet, rows);
      };

      const res = context.runWeeklyPaidSubscriptionAudit();
      expect(res.status).toBe("SUCCESS");
      expect(res.skipped).toBe(1);
      expect(res.resurfaced).toBe(1);
      expect(res.updated).toBe(2);
      expect(res.inserted).toBe(1);
      expect(calls.getMessagesForThreads).toBe(1);
      expect(batchAppendCalls.length).toBe(1);

      // Row 7 (Keep) untouched on normal Recurring Receipt
      expect(audit.rows[0]![11]).toBe("Keep");
      // Row 8 (Canceled) re-surfaced to Pending on Price Increase while preserving First Seen & Notes
      expect(audit.rows[1]![2]).toBe("Price Increase");
      expect(audit.rows[1]![9]).toBe("2026-10-01");
      expect(audit.rows[1]![11]).toBe("Pending");
      expect(audit.rows[1]![13]).toBe("Old cancel");
      // Row 9 (Pending) updated in place with sanitized subject and preserved First Seen & Notes
      expect(audit.rows[2]![6]).toBe("'=HYPERLINK(\"x\") receipt");
      expect(audit.rows[2]![9]).toBe("2026-12-10");
      expect(audit.rows[2]![13]).toBe("Watch this");
      // Row 10 (New) appended via batchAppendRows with Sender_Rules Match populated
      expect(audit.rows[3]![0]).toBe("support@nabucasa.com");
      expect(audit.rows[3]![8]).toBe("RUL-001 (Nabu Casa Renewal Alerts)");
      expect(audit.rows[3]![11]).toBe("Pending");
    });

    test("exits early without scanning Gmail when SYSTEM_STATE_MACHINE is PAUSED", () => {
      const audit = makeAuditSheet([]);
      const { gmail, calls } = makeGmailMock(() => {
        throw new Error("GmailApp.search must not be called while PAUSED");
      });
      const { context } = loadGtdContext({
        SpreadsheetApp: { openById: () => makePaidSS(audit.sheet, { systemState: "PAUSED" }) },
        GmailApp: gmail,
      });

      const res = context.runWeeklyPaidSubscriptionAudit();
      expect(res.status).toBe("PAUSED");
      expect(calls.search.length).toBe(0);
      expect(audit.stats.setValuesCalls).toEqual([]);
    });

    test("stops scanning when isBudgetExpired_() trips mid-run and still persists partial results", () => {
      const audit = makeAuditSheet([]);
      const threads = [
        makeSubscriptionThread([makePaidMsg({ from: "One <one@paid.test>", subject: "Monthly charge $9.99" })]),
        makeSubscriptionThread([makePaidMsg({ from: "Two <two@paid.test>", subject: "Monthly charge $12.99" })]),
      ];
      const { gmail } = makeGmailMock((offset) => (offset === 0 ? threads : []));
      const { context } = loadGtdContext({
        SpreadsheetApp: { openById: () => makePaidSS(audit.sheet) },
        GmailApp: gmail,
      });

      let checks = 0;
      context.Harness.createExecutionBudget = () => ({ isTimeExpiring: () => ++checks > 2 });

      const res = context.runWeeklyPaidSubscriptionAudit();
      expect(res.status).toBe("SUCCESS");
      expect(res.budgetExpired).toBe(true);
      expect(res.scannedThreads).toBe(1);
      expect(res.inserted).toBe(1);
      expect(audit.rows.length).toBe(1);
      expect(audit.rows[0]![0]).toBe("one@paid.test");
    });

    test("raises URGENT: GTD Paid Subscription Audit Failure task alert on unhandled error", () => {
      const alerts: any[] = [];
      const { gmail } = makeGmailMock(() => []);
      const { context } = loadGtdContext({
        SpreadsheetApp: { openById: () => makePaidSS(null) },
        GmailApp: gmail,
        Tasks: {
          newTask: () => ({}),
          Tasks: {
            insert: (task: any) => {
              alerts.push(task);
              return task;
            },
          },
        },
      });

      expect(() => context.runWeeklyPaidSubscriptionAudit()).toThrow("Missing tab: Paid_Subscription_Audit");
      expect(alerts.length).toBe(1);
      expect(alerts[0].title).toBe("URGENT: GTD Paid Subscription Audit Failure");
    });

    test("skips Not a Subscription, only re-surfaces Keep on newer Upcoming Renewal, preserves emailCount on resurface, and expands grid", () => {
      // Header row 6 + 3 rows => maxRows = 9 (grid full before appending 1 new row).
      const audit = makeAuditSheet(
        [
          ["notasub@store.test", "Retail", "Recurring Receipt", "$20.00", "Monthly", 1, "Old", "2026-12-01", "None", "2026-11-01", "2026-12-01", "Not a Subscription", "2026-12-01", "Ignore"],
          ["keep-stale@cloud.test", "Stale Keep", "Upcoming Renewal", "$10.00", "Monthly", 1, "Old renewal", "2026-12-20", "None", "2026-11-01", "2026-12-20", "Keep", "2026-12-21", "Keep it"],
          ["keep-new@cloud.test", "New Keep", "Recurring Receipt", "$10.00", "Monthly", 1, "Old", "2026-12-01", "None", "2026-11-01", "2026-12-01", "Keep", "2026-12-10", "Watch"],
        ],
        9
      );

      const threads = [
        makeSubscriptionThread([
          makePaidMsg({ from: "Retail <notasub@store.test>", subject: "Monthly charge $20.00", body: "Subscription receipt" }),
          makePaidMsg({ from: "Stale Keep <keep-stale@cloud.test>", subject: "Upcoming renewal", body: "Your subscription renews on Jan 1 for $10.00", date: "2026-12-20T12:00:00Z" }),
          makePaidMsg({ from: "New Keep <keep-new@cloud.test>", subject: "Subscription receipt", body: "Charged $10.00 monthly", date: "2026-12-22T12:00:00Z" }),
          makePaidMsg({ from: "New Keep <keep-new@cloud.test>", subject: "Upcoming renewal", body: "Your subscription renews on Jan 1 for $12.00", date: "2026-12-23T12:00:00Z" }),
          makePaidMsg({ from: "Brand New <new@paid.test>", subject: "Monthly charge $7.99", body: "Subscription receipt", date: "2026-12-24T12:00:00Z" }),
        ]),
      ];

      const { gmail, calls } = makeGmailMock((offset) => (offset === 0 ? threads : []));
      const { context } = loadGtdContext({
        SpreadsheetApp: { openById: () => makePaidSS(audit.sheet) },
        GmailApp: gmail,
      });

      const res = context.runWeeklyPaidSubscriptionAudit();
      expect(res.status).toBe("SUCCESS");
      expect(res.skipped).toBe(2);
      expect(res.resurfaced).toBe(1);
      expect(res.updated).toBe(1);
      expect(res.inserted).toBe(1);

      // Base query runs when under the 250-thread cap (no redundant second RPC)
      expect(calls.search.map((c) => c.q)).toEqual([
        "newer_than:7d -in:spam -in:trash",
      ]);

      // Not a Subscription and stale Upcoming Renewal stay untouched
      expect(audit.rows[0]![11]).toBe("Not a Subscription");
      expect(audit.rows[1]![11]).toBe("Keep");

      // Newer Upcoming Renewal re-surfaces Keep and preserves emailCount (both messages counted)
      expect(audit.rows[2]![11]).toBe("Pending");
      expect(audit.rows[2]![2]).toBe("Upcoming Renewal");
      expect(audit.rows[2]![5]).toBe(2);
      expect(audit.rows[2]![12]).toBe("");

      // Grid expanded past maxRows = 9 to append new row at row 10
      expect(audit.stats.insertRowsAfterCalls).toEqual([[9, 1]]);
      expect(audit.rows[3]![0]).toBe("new@paid.test");
    });
  });

  test("callGeminiDecisionsApi sends POST /v1beta/decisions with x-goog-api-key and parses answers + usage", () => {
    let capturedUrl = "";
    let capturedOpts: any = null;

    const { context } = loadGtdContext({
      UrlFetchApp: createUrlFetchAppMock((url, opts) => {
        capturedUrl = url;
        capturedOpts = opts;
        return createHttpResponse(200, {
          answers: {
            gtd_state: {
              type: "choice",
              choice: "done",
              confidence: 0.96,
              probabilities: { done: 0.96, someday: 0.03, next_action: 0.01 },
            },
            requires_calendar_event: {
              type: "noul",
              noul: 0.02,
              confidence: 0.98,
            },
            requires_google_task: {
              type: "noul",
              noul: 0.05,
              confidence: 0.95,
            },
          },
          usage: {
            total_input_tokens: 412,
            total_output_tokens: 0,
            total_tokens: 412,
          },
        });
      }),
    });

    const res = context.callGeminiDecisionsApi("Subject: Monthly statement", "test_api_key");

    expect(capturedUrl).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(capturedOpts.method).toBe("post");
    expect(capturedOpts.contentType).toBe("application/json");
    expect(capturedOpts.headers["x-goog-api-key"]).toBe("test_api_key");

    const body = JSON.parse(capturedOpts.payload);
    expect(body.model).toBe("gemini-decision-1");
    expect(body.input).toBe("Subject: Monthly statement");
    expect(body.questions.gtd_state.type).toBe("choice");
    expect(typeof body.questions.gtd_state.instructions).toBe("string");
    expect(body.questions.gtd_state.criteria.next_action).toBeDefined();
    expect(body.questions.requires_calendar_event.type).toBe("noul");
    expect(body.questions.requires_google_task.type).toBe("noul");

    expect(res.gtd_state).toBe("done");
    expect(res.confidence).toBe(0.96);
    expect(res.probabilities).toEqual({ done: 0.96, someday: 0.03, next_action: 0.01 });
    expect(res.requires_calendar_event).toBe(false);
    expect(res.requires_google_task).toBe(false);
    expect(res.inputTokens).toBe(412);
    expect(res.outputTokens).toBe(0);
  });

  test("callGeminiDecisionsApi throws descriptive error on non-200 response", () => {
    const { context } = loadGtdContext({
      UrlFetchApp: createUrlFetchAppMock(() =>
        createHttpResponse(404, '{"error":{"code":404,"message":"Not Found"}}'),
      ),
    });

    expect(() => context.callGeminiDecisionsApi("Test email", "test_api_key")).toThrow(
      "Decisions API failed [404]: HTTP_404"
    );
  });

  test("callGeminiDecisionsApi handles daily quota 429 by banning model and skipping repeat fetch", () => {
    const urlFetchApp = createUrlFetchAppMock(() =>
      createHttpResponse(
        429,
        '{"error":{"code":429,"message":"You exceeded your daily quota (GenerateRequestsPerDayPerProjectPerModel)"}}',
      ),
    );
    const { context } = loadGtdContext({
      CacheService: createCacheServiceMock(),
      UrlFetchApp: urlFetchApp,
    });

    expect(() => context.callGeminiDecisionsApi("First email", "test_api_key")).toThrow(
      "Decisions API failed [429]: DAILY_QUOTA"
    );
    expect(() => context.callGeminiDecisionsApi("Second email", "test_api_key")).toThrow(
      "Decisions API failed [DAILY_QUOTA_BANNED]"
    );
    expect(urlFetchApp.calls.length).toBe(1);
  });

  test("callGeminiDecisionsApi delegates to SparkCore.callDecisionsAPI and preserves noul thresholds", () => {
    const seen: { input: any; questions: any; apiKey: any } = { input: null, questions: null, apiKey: null };
    const { context } = loadGtdContext();
    context.SparkCore.callDecisionsAPI = (input: any, questions: any, apiKey: any) => {
      seen.input = input;
      seen.questions = questions;
      seen.apiKey = apiKey;
      return {
        ok: true,
        model: "gemini-decision-1",
        latencyMs: 17,
        results: {
          gtd_state: {
            choice: "scheduled",
            confidence: 0.91,
            probabilities: { scheduled: 0.91, next_action: 0.09 },
          },
          requires_calendar_event: { noul: 0.5 },
          requires_google_task: { noul: 0.49 },
        },
        usage: { total_input_tokens: 120, total_output_tokens: 0 },
      };
    };

    const res = context.callGeminiDecisionsApi("Meet tomorrow at 10am", "k_123");
    expect(seen.input).toBe("Meet tomorrow at 10am");
    expect(seen.apiKey).toBe("k_123");
    expect(seen.questions.gtd_state.type).toBe("choice");
    expect(seen.questions.requires_calendar_event.type).toBe("noul");
    expect(seen.questions.requires_google_task.type).toBe("noul");
    expect(res).toEqual({
      latencyMs: 17,
      gtd_state: "scheduled",
      confidence: 0.91,
      probabilities: { scheduled: 0.91, next_action: 0.09 },
      requires_calendar_event: true,
      requires_google_task: false,
      inputTokens: 120,
      outputTokens: 0,
    });
  });
});

describe("GTD runDailyGtdTriage", () => {
  test("runDailyGtdTriage batches getMessagesForThreads and caches getUserLabelByName calls", () => {
    const labelNames = [
      "GTD/Next-Action",
      "GTD/Waiting-For",
      "GTD/Scheduled",
      "GTD/Someday",
      "GTD/Done",
      "references/pending",
      "references/reviewed",
    ];
    const labelObjects: Record<string, { getName: () => string }> = {};
    for (const name of labelNames) {
      labelObjects[name] = { getName: () => name };
    }

    let getMessagesCalls = 0;
    const getUserLabelCalls: string[] = [];

    const makeThread = (id: string, subject: string, from: string) => {
      const current = new Set<string>();
      const msg = {
        getSubject: () => subject,
        getFrom: () => from,
        getPlainBody: () => "Body for " + subject,
      };
      return {
        getId: () => id,
        getLabels: () => Array.from(current).map((name) => labelObjects[name]!),
        removeLabel: (l: { getName: () => string }) => current.delete(l.getName()),
        addLabel: (l: { getName: () => string }) => current.add(l.getName()),
        moveToArchive: () => {},
        _messages: [msg],
        _labels: current,
      };
    };

    const threads = [
      makeThread("t1", "Ref check 1", "a@skillsurvey.com"),
      makeThread("t2", "Ref check 2", "b@skillsurvey.com"),
      makeThread("t3", "Ref check 3", "c@skillsurvey.com"),
      makeThread("t4", "Ref check 4", "d@skillsurvey.com"),
    ];

    const mockSS = {
      getSheetByName: (name: string) => {
        if (name === "System_Config") {
          return {
            getLastRow: () => 2,
            getDataRange: () => ({
              getValues: () => [
                ["Key", "Value"],
                ["SYSTEM_STATE_MACHINE", "ACTIVE"],
              ],
            }),
          };
        }
        if (name === "Sender_Rules") {
          return {
            getLastRow: () => 4,
            getDataRange: () => ({
              getValues: () => [
                ["GTD Control Plane — Sender Rules"],
                [],
                ["Rule ID", "Rule Name", "Match Field", "Match Operator", "Match Pattern", "Target GTD State", "Assigned Priority", "Auto-Archive", "Apply Label", "Rule Status", "Execution Notes"],
                ["RUL-011", "Ref", "Sender Domain", "CONTAINS", "skillsurvey.com", "GTD/Next-Action", "Medium", "TRUE", "TRUE", "Active", "references/pending"],
              ],
            }),
          };
        }
        return null;
      },
    };

    const { context } = loadGtdContext({
      SpreadsheetApp: {
        openById: () => mockSS,
      },
      GmailApp: {
        getUserLabelByName: (name: string) => {
          getUserLabelCalls.push(name);
          return labelObjects[name] || null;
        },
        search: (q: string) => (q.includes("in:inbox") ? threads : []),
        getMessagesForThreads: (ts: any[]) => {
          getMessagesCalls++;
          return ts.map((t: any) => t._messages);
        },
      },
      Tasks: {
        Tasks: {
          list: () => ({ items: [] }),
          insert: (payload: any) => ({ id: "task_1", ...payload }),
        },
      },
    });

    context.ensureWeeklyLogSheet = () => ({
      getSheetByName: () => ({
        getLastRow: () => 1,
        getRange: () => ({ setValues: () => {} }),
      }),
    });

    const res = context.runDailyGtdTriage();
    expect(res.status).toBe("SUCCESS");
    expect(res.processed).toBe(4);
    expect(getMessagesCalls).toBe(1);
    // Label lookups must be bounded and must not scale with the number of inbox threads.
    const lookupCounts = new Map<string, number>();
    for (const name of getUserLabelCalls) {
      lookupCounts.set(name, (lookupCounts.get(name) ?? 0) + 1);
    }
    expect(lookupCounts.size).toBeLessThanOrEqual(labelNames.length);
    // Bounded O(1) per-label lookups (at most 2: once in syncReferenceRequestLabels, once in buildGtdLabelCache_).
    for (const count of lookupCounts.values()) {
      expect(count).toBeLessThanOrEqual(2);
    }
    for (const t of threads) {
      expect(t._labels.has("GTD/Next-Action")).toBe(true);
      expect(t._labels.has("references/pending")).toBe(true);
    }
  });
});
