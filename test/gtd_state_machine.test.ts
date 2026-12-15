import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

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
  const code = fs.readFileSync(path.join(projectsDir, "gtd-state-machine", "Code.gs"), "utf-8");
  const logs: string[] = [];

  const context: Record<string, any> = {
    Logger: { log: (msg: string) => logs.push(msg) },
    Utilities: {
      formatDate: (d: Date, _tz: string, fmt: string) =>
        fmt === "yyyy-MM-dd" ? d.toISOString().slice(0, 10) : d.toISOString().slice(0, 4),
      sleep: () => {},
    },
    CacheService: {
      getScriptCache: () => ({
        get: () => null,
        put: () => {},
        remove: () => {},
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k: string) => (k === "GEMINI_API_KEY" ? "fake_key" : null),
        setProperty: () => {},
        deleteProperty: () => {},
      }),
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
    vm.runInContext(coreCodeMap[file]!, context);
  }
  vm.runInContext(code, context);
  return { context, logs };
}

describe("GTD State Machine (projects/gtd-state-machine/Code.gs)", () => {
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

  test("testGtdDryRun validates Control Plane tabs, Gmail labels, and API key", () => {
    const { context } = loadGtdContext({
      SpreadsheetApp: {
        openById: () => ({
          getSheetByName: (name: string) =>
            ["System_Config", "State_Ledger", "Sender_Rules", "Weekly_Log_Registry", "Subscription_Audit"].includes(name)
              ? {}
              : null,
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
  });

  test("setupGtdTriggers installs daily 8:45, Friday 15:00 subscription audit, and Sunday 18:00 weekly audit triggers", () => {
    const installed: any[] = [];
    const { context } = loadGtdContext({
      ScriptApp: {
        WeekDay: {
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

  test("runWeeklySubscriptionAudit aggregates 7d subscriptions, skips Keep/Unsubscribed, updates Pending in place, and flags Sender_Rules matches", () => {
    const proto = "https" + "://";
    // Simulated Subscription_Audit sheet grid starting at row 7 (index 0 => row 7)
    const sheetRows: any[][] = [
      // Row 7: Keep sender (must be skipped)
      [
        "keep@newsletter.test",
        "Keep Digest",
        "Newsletter",
        2,
        0,
        0,
        "Old issue",
        "URL",
        "None",
        "2026-12-01",
        "2026-12-08",
        "Keep",
        "2026-12-08",
        "Favorite newsletter",
      ],
      // Row 8: Existing Pending sender (must update in place, preserving First Seen and Notes)
      [
        "promo@store.test",
        "Big Store",
        "Promotions / Marketing",
        1,
        1,
        1,
        "Old Sale",
        "URL",
        "None",
        "2026-12-05",
        "2026-12-08",
        "Pending",
        "",
        "Watch volume",
      ],
    ];

    const auditSheetMock = {
      getLastRow: () => 6 + sheetRows.length,
      getRange: (row: number, _col: number, numRows: number, _numCols: number) => ({
        getValues: () => sheetRows.slice(row - 7, row - 7 + numRows),
        setValues: (vals: any[][]) => {
          for (let i = 0; i < vals.length; i++) {
            sheetRows[row - 7 + i] = vals[i]!;
          }
        },
      }),
    };

    const mockSS = {
      getSheetByName: (name: string) => {
        if (name === "System_Config") {
          return {
            getDataRange: () => ({
              getValues: () => [["SYSTEM_STATE_MACHINE", "ACTIVE"]],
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
        if (name === "Subscription_Audit") return auditSheetMock;
        return null;
      },
    };

    const makeMsg = (opts: {
      from: string;
      subject: string;
      unread: boolean;
      date: string;
      unsub?: string;
      unsubPost?: string;
    }) => ({
      getFrom: () => opts.from,
      getSubject: () => opts.subject,
      isUnread: () => opts.unread,
      getDate: () => new Date(opts.date),
      getHeader: (h: string) => {
        if (h === "List-Unsubscribe") return opts.unsub || "";
        if (h === "List-Unsubscribe-Post") return opts.unsubPost || "";
        return "";
      },
    });

    const threads = [
      {
        getLabels: () => [],
        getMessages: () => [
          makeMsg({
            from: "Keep Digest <keep@newsletter.test>",
            subject: "New issue",
            unread: false,
            date: "2026-12-14T10:00:00Z",
            unsub: "<" + proto + "localhost/keep-unsub>",
          }),
          makeMsg({
            from: "Big Store <promo@store.test>",
            subject: "50% off today",
            unread: true,
            date: "2026-12-14T12:00:00Z",
            unsub: "<" + proto + "localhost/store-unsub>",
            unsubPost: "List-Unsubscribe=One-Click",
          }),
          makeMsg({
            from: "Big Store <promo@store.test>",
            subject: "Flash sale reminder",
            unread: false,
            date: "2026-12-15T09:00:00Z",
            unsub: "<" + proto + "localhost/store-unsub>",
            unsubPost: "List-Unsubscribe=One-Click",
          }),
          makeMsg({
            from: "Nabu Casa <support@nabucasa.com>",
            subject: "Monthly update",
            unread: true,
            date: "2026-12-15T11:00:00Z",
            unsub: "<" + proto + "localhost/nabucasa-unsub>",
          }),
          // Non-subscription personal email (no List-Unsubscribe header)
          makeMsg({
            from: "Friend <friend@personal.test>",
            subject: "Lunch?",
            unread: true,
            date: "2026-12-15T12:00:00Z",
          }),
        ],
      },
    ];

    const { context } = loadGtdContext({
      SpreadsheetApp: { openById: () => mockSS },
      GmailApp: {
        search: (_q: string, offset: number) => (offset === 0 ? threads : []),
      },
    });

    const res = context.runWeeklySubscriptionAudit();
    expect(res.status).toBe("SUCCESS");
    expect(res.scannedThreads).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.updated).toBe(1);
    expect(res.inserted).toBe(1);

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
});
