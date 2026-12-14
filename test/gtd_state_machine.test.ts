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
            ["System_Config", "State_Ledger", "Sender_Rules", "Weekly_Log_Registry"].includes(name) ? {} : null,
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

  test("setupGtdTriggers passes ScriptApp.WeekDay.SUNDAY enum and 8:45 daily schedule", () => {
    const installed: any[] = [];
    const { context } = loadGtdContext({
      ScriptApp: {
        WeekDay: { SUNDAY: { _day: "SUNDAY" }, MONDAY: { _day: "MONDAY" } },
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
      { handler: "runWeeklyGtdAudit", type: "weekly", day: { _day: "SUNDAY" }, hour: 18 },
    ]);
  });
});
