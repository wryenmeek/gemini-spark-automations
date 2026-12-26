import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

const repoRoot = path.join(import.meta.dir, "..");
const coreDir = path.join(repoRoot, "core");
const coreSrcDir = path.join(coreDir, "src");

interface GasLibraryLoadResult {
  context: Record<string, any>;
  gasProxy: Record<string, any>;
  topLevelFunctions: Set<string>;
  topLevelVars: Set<string>;
  filePushOrder: string[];
  sourceByFile: Record<string, string>;
}

/**
 * Simulates Google Apps Script's Library Namespace Proxy.
 *
 * In GAS V8 runtime, when ConsumerProject links `SparkCore` as a Library,
 * `SparkCore.<member>` ONLY resolves:
 *   1. Top-level `function <name>(...)` declarations (excluding private helpers ending/starting with `_`)
 *   2. Top-level `var <name>` bindings
 *
 * Methods nested exclusively inside `var SparkCore = { foo() {} }` are NOT reachable as
 * `SparkCore.foo()` in GAS (they would require `SparkCore.SparkCore.foo()`).
 */
async function loadSimulatedGasLibrary(mocks: Record<string, any> = {}): Promise<GasLibraryLoadResult> {
  const claspConfig = JSON.parse(await Bun.file(path.join(coreDir, ".clasp.json")).text());
  const filePushOrder: string[] = claspConfig.filePushOrder || [];

  const sourceByFile: Record<string, string> = {};
  const topLevelFunctions = new Set<string>();
  const topLevelVars = new Set<string>();

  for (const file of filePushOrder) {
    const src = await Bun.file(path.join(coreSrcDir, file)).text();
    sourceByFile[file] = src;

    // Extract genuine top-level (column-0) function declarations and var declarations
    const lines = src.split(/\r?\n/);
    for (const line of lines) {
      const fnMatch = line.match(/^function\s+([A-Za-z_$][\w$]*)\s*\(/);
      if (fnMatch) {
        const name = fnMatch[1]!;
        if (!name.startsWith("_") && !name.endsWith("_")) {
          topLevelFunctions.add(name);
        }
      }
      const varMatch = line.match(/^var\s+([A-Za-z_$][\w$]*)\b/);
      if (varMatch) {
        const name = varMatch[1]!;
        if (!name.startsWith("_") && !name.endsWith("_")) {
          topLevelVars.add(name);
        }
      }
    }
  }

  const context: Record<string, any> = {
    Logger: { log: () => {} },
    Utilities: {
      formatDate: (d: Date, _tz: string, fmt: string) =>
        fmt === "yyyy-MM-dd" ? d.toISOString().slice(0, 10) : d.toISOString().slice(0, 4),
      sleep: () => {},
      base64Encode: (b: number[]) => Buffer.from(b).toString("base64"),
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
        getProperty: () => null,
        setProperty: () => {},
        deleteProperty: () => {},
        getProperties: () => ({}),
      }),
    },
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
    ...mocks,
  };

  vm.createContext(context);
  for (const file of filePushOrder) {
    vm.runInContext(sourceByFile[file]!, context, { filename: file });
  }

  // Construct strict GAS Library Proxy exposing ONLY top-level functions & vars
  const gasProxy: Record<string, any> = {};
  for (const fnName of topLevelFunctions) {
    gasProxy[fnName] = context[fnName];
  }
  for (const varName of topLevelVars) {
    gasProxy[varName] = context[varName];
  }

  return {
    context,
    gasProxy,
    topLevelFunctions,
    topLevelVars,
    filePushOrder,
    sourceByFile,
  };
}

function collectConsumerScriptFiles(): string[] {
  const results: string[] = [];

  // 1. All projects inside gemini-spark-automations/projects/
  const projectsDir = path.join(repoRoot, "projects");
  if (fs.existsSync(projectsDir)) {
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === ".git") continue;
          walk(full);
        } else if (entry.isFile() && /\.(gs|js)$/.test(entry.name)) {
          results.push(full);
        }
      }
    };
    walk(projectsDir);
  }

  // 2. Sibling writing-style-automation repo if present and readable on this machine
  const wsaSrc = "/Users/wryen/Documents/Gemini/writing-style-automation/src/Code.js";
  try {
    fs.accessSync(wsaSrc, fs.constants.R_OK);
    results.push(wsaSrc);
  } catch {
    // Sibling repo not present or not readable in this environment
  }

  return results;
}

describe("SparkCore Architecture Guardrails", () => {
  test("1. GAS Library Surface Parity: every SparkCore facade member is exposed at top level in GAS proxy", async () => {
    const { context, gasProxy } = await loadSimulatedGasLibrary();
    const facadeKeys = Object.keys(context.SparkCore);

    expect(facadeKeys.length).toBeGreaterThan(30);

    const missingInGas: string[] = [];
    for (const key of facadeKeys) {
      if (gasProxy[key] === undefined) {
        missingInGas.push(key);
      }
    }

    expect(missingInGas).toEqual([]);

    // Verify all 5 modular subsystems are exposed on the GAS proxy
    for (const subsystem of ["GeminiFleet", "DriveMetadata", "DriveUtils", "SheetKit", "Harness"]) {
      expect(gasProxy[subsystem]).toBeDefined();
      expect(typeof gasProxy[subsystem]).toBe("object");
    }

    // Smoke-execute top-level GAS library proxy functions end-to-end
    expect(gasProxy.extractFileId("https://drive.google.com/file/d/1a3FMHki_nWCJarJPmrovlxvMfEEI89KL/view")).toBe(
      "1a3FMHki_nWCJarJPmrovlxvMfEEI89KL"
    );
    expect(gasProxy.sanitizeCellValue("=CMD()")).toBe("'=CMD()");
    expect(gasProxy.parseMetadata('{"schema_v":1,"doc_type":"Policy"}')).toEqual({ schema_v: 1, doc_type: "Policy" });
    expect(gasProxy.isDailyQuotaError(429, "requests per day limit: 0")).toBe(true);
    expect(gasProxy.isAiTaggedInDescription('{"author_type":"ai_generated"}')).toBe(true);
    expect(gasProxy.createExecutionBudget(1000).maxRunTimeMs).toBe(1000);
    expect(Array.isArray(gasProxy.DEFAULT_MODEL_LADDER)).toBe(true);
  });

  test("2. Consumer Contract Integrity: every SparkCore.<member> call across consumer projects resolves on GAS proxy", async () => {
    const { gasProxy } = await loadSimulatedGasLibrary();
    const consumerFiles = collectConsumerScriptFiles();
    expect(consumerFiles.length).toBeGreaterThan(0);

    const unresolved: string[] = [];
    const directRegex = /\bSparkCore\.([A-Za-z_$][\w$]*)\b/g;
    const subsystemRegex = /\bSparkCore\.(GeminiFleet|DriveMetadata|DriveUtils|SheetKit|Harness)\.([A-Za-z_$][\w$]*)\b/g;

    for (const filePath of consumerFiles) {
      const content = await Bun.file(filePath).text();
      const rel = path.relative(repoRoot, filePath);

      for (const match of content.matchAll(directRegex)) {
        const member = match[1]!;
        if (gasProxy[member] === undefined) {
          unresolved.push(`${rel}: SparkCore.${member}`);
        }
      }

      for (const match of content.matchAll(subsystemRegex)) {
        const sub = match[1]!;
        const member = match[2]!;
        if (!gasProxy[sub] || gasProxy[sub][member] === undefined) {
          unresolved.push(`${rel}: SparkCore.${sub}.${member}`);
        }
      }
    }

    expect(unresolved).toEqual([]);
  });

  test("3. Manifest & Advanced Services: appsscript.json declares every Advanced Service used in core/src", async () => {
    const { sourceByFile } = await loadSimulatedGasLibrary();
    const manifest = JSON.parse(await Bun.file(path.join(coreSrcDir, "appsscript.json")).text());
    const allCoreSource = Object.values(sourceByFile).join("\n");

    expect(manifest.runtimeVersion).toBe("V8");

    const enabledServices: Array<{ userSymbol: string; serviceId: string; version: string }> =
      manifest.dependencies?.enabledAdvancedServices || [];
    const scopes: string[] = manifest.oauthScopes || [];

    // If core code uses Tasks Advanced Service, appsscript.json MUST declare Tasks v1 + tasks scope
    if (/\bTasks\.(Tasks|newTask)\b/.test(allCoreSource)) {
      const tasksEntry = enabledServices.find(
        (s) => s.userSymbol === "Tasks" && s.serviceId === "tasks" && s.version === "v1"
      );
      expect(tasksEntry).toBeDefined();
      expect(scopes).toContain("https://www.googleapis.com/auth/tasks");
    }

    // Core base scopes required by DriveUtils, DriveMetadata, SheetKit, GeminiFleet, Harness
    for (const requiredScope of [
      "https://www.googleapis.com/auth/drive",
      "https://www.googleapis.com/auth/documents",
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/script.external_request",
      "https://www.googleapis.com/auth/script.scriptapp",
      "https://www.googleapis.com/auth/script.send_mail",
    ]) {
      expect(scopes).toContain(requiredScope);
    }
  });

  test("4. Clasp Push Order: filePushOrder includes all core/src scripts with SparkCore.js strictly last", async () => {
    const claspConfig = JSON.parse(await Bun.file(path.join(coreDir, ".clasp.json")).text());
    const filePushOrder: string[] = claspConfig.filePushOrder || [];

    const actualScripts = fs
      .readdirSync(coreSrcDir)
      .filter((f) => /\.(js|gs)$/.test(f))
      .sort();

    expect([...filePushOrder].sort()).toEqual(actualScripts);
    expect(filePushOrder[filePushOrder.length - 1]).toBe("SparkCore.js");
  });

  test("5. Model Hygiene Guard: no deprecated gemini-2.0-* models in DEFAULT_MODEL_LADDER and gemma is excluded", async () => {
    const { gasProxy } = await loadSimulatedGasLibrary();
    const ladder: string[] = gasProxy.DEFAULT_MODEL_LADDER;

    expect(ladder.length).toBeGreaterThanOrEqual(6);
    expect(ladder.some((m) => m.startsWith("gemini-2.0"))).toBe(false);
    expect(new Set(ladder).size).toBe(ladder.length);

    const excluded: string[] = gasProxy.GeminiFleet.EXCLUDED_KEYWORDS;
    for (const kw of ["gemma", "embed", "tts", "image", "lyria"]) {
      expect(excluded).toContain(kw);
    }
  });

  test("6. Dynamic Model Ladder Guard: consumer projects do not bypass SparkCore.GeminiFleet with direct :generateContent calls", async () => {
    const violations: string[] = [];
    const projectsRoot = path.join(repoRoot, "projects");
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const codePath = path.join(projectsRoot, entry.name, "Code.gs");
      if (!fs.existsSync(codePath)) continue;
      const lines = fs.readFileSync(codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.includes(":generateContent")) {
          violations.push(`${entry.name}/Code.gs:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("7. Doc/Code Mirror & BOM Guard: synced docs match Code.gs and carry no UTF-8 BOM", async () => {
    const pairs: Array<[string, string]> = [
      ["projects/receipts-ingestion/Code.gs", "docs/Receipts_Ingestion_Automation_Code.gs.md"],
      ["projects/drive-tagging/Code.gs", "docs/Drive_Tagging_Automation_Code.gs.md"],
      ["projects/knowledge-graph-ingestion/Code.gs", "docs/Knowledge_Graph_Automation_Code.gs.md"],
      ["projects/writing-style-index/Code.gs", "docs/Writing_Style_Index_Automation_Code.gs.md"],
    ];
    const bomViolations: string[] = [];
    const syncViolations: string[] = [];

    for (const [codeRel, docRel] of pairs) {
      const codeBuf = fs.readFileSync(path.join(repoRoot, codeRel));
      const docBuf = fs.readFileSync(path.join(repoRoot, docRel));
      if (codeBuf.length >= 3 && codeBuf[0] === 0xef && codeBuf[1] === 0xbb && codeBuf[2] === 0xbf) {
        bomViolations.push(codeRel);
      }
      if (docBuf.length >= 3 && docBuf[0] === 0xef && docBuf[1] === 0xbb && docBuf[2] === 0xbf) {
        bomViolations.push(docRel);
      }
      const codeText = codeBuf.toString("utf8").trim();
      const docText = docBuf.toString("utf8");
      const match = docText.match(/```(?:javascript|js)?\r?\n([\s\S]*?)```/);
      if (!match || match[1]!.trim() !== codeText) {
        syncViolations.push(`${docRel} out of sync with ${codeRel}`);
      }
    }
    expect(bomViolations).toEqual([]);
    expect(syncViolations).toEqual([]);
  });

  test("8. Consumer Manifest Parity: projects/*/appsscript.json declares Advanced Services used in Code.gs", async () => {
    const servicePatterns: Array<[string, RegExp]> = [
      ["drive", /\bDrive\.[A-Z]/],
      ["gmail", /\bGmail\.[A-Z]/],
      ["calendar", /\bCalendar\.[A-Z]/],
      ["tasks", /\bTasks\.[A-Z]/],
      ["sheets", /\bSheets\.[A-Z]/],
    ];
    const missing: string[] = [];
    const projectsRoot = path.join(repoRoot, "projects");
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const codePath = path.join(projectsRoot, entry.name, "Code.gs");
      const manifestPath = path.join(projectsRoot, entry.name, "appsscript.json");
      if (!fs.existsSync(codePath) || !fs.existsSync(manifestPath)) continue;
      const code = fs.readFileSync(codePath, "utf8");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const enabled = new Set<string>(
        ((manifest.dependencies && manifest.dependencies.enabledAdvancedServices) || []).map((s: any) =>
          String(s.serviceId || "").toLowerCase(),
        ),
      );
      for (const [serviceId, pattern] of servicePatterns) {
        if (pattern.test(code) && !enabled.has(serviceId)) {
          missing.push(`${entry.name}: uses ${serviceId} Advanced Service but omits it from appsscript.json`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test("9. Error Handling Guard: silent empty catch blocks do not increase beyond baseline", async () => {
    const BASELINE_MAX_EMPTY_CATCHES = 18;
    const emptyCatchRe = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
    let total = 0;
    const targets: string[] = [];
    for (const f of fs.readdirSync(coreSrcDir)) {
      if (/\.(js|gs)$/.test(f)) targets.push(path.join(coreSrcDir, f));
    }
    const projectsRoot = path.join(repoRoot, "projects");
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const codePath = path.join(projectsRoot, entry.name, "Code.gs");
      if (fs.existsSync(codePath)) targets.push(codePath);
    }
    for (const filePath of targets) {
      const content = fs.readFileSync(filePath, "utf8");
      const matches = content.match(emptyCatchRe);
      if (matches) {
        total += matches.length;
      }
    }
    expect(total).toBeLessThanOrEqual(BASELINE_MAX_EMPTY_CATCHES);
  });

  test("10. Batch Write Guard: raw appendRow() calls do not increase beyond baseline", async () => {
    const BASELINE_MAX_APPEND_ROWS = 26;
    const violations: string[] = [];
    const projectsRoot = path.join(repoRoot, "projects");
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const codePath = path.join(projectsRoot, entry.name, "Code.gs");
      if (!fs.existsSync(codePath)) continue;
      const lines = fs.readFileSync(codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/\.appendRow\s*\(/.test(line) && !line.trim().startsWith("//")) {
          violations.push(`${entry.name}/Code.gs:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations.length).toBeLessThanOrEqual(BASELINE_MAX_APPEND_ROWS);
  });

  test("11. Hardcoded Generative Model Literals Guard: count does not increase beyond baseline", async () => {
    const BASELINE_MAX_MODEL_LITERALS = 38;
    const allowlist = new Set(["gemini-decision-1"]);
    const modelRe = /['"](gemini-\d+(?:\.\d+)?-[a-z0-9.-]+)['"]/g;
    const violations: string[] = [];
    const projectsRoot = path.join(repoRoot, "projects");
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const codePath = path.join(projectsRoot, entry.name, "Code.gs");
      if (!fs.existsSync(codePath)) continue;
      const lines = fs.readFileSync(codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.trim().startsWith("//")) continue;
        let m: RegExpExecArray | null;
        while ((m = modelRe.exec(line)) !== null) {
          if (!allowlist.has(m[1]!)) {
            violations.push(`${entry.name}/Code.gs:${i + 1}: ${m[1]}`);
          }
        }
      }
    }
    expect(violations.length).toBeLessThanOrEqual(BASELINE_MAX_MODEL_LITERALS);
  });

  function getChangedRepoFiles(): Set<string> {
    try {
      const proc = Bun.spawnSync(["git", "diff", "--name-only", "origin/main...HEAD"], { cwd: repoRoot });
      if (proc.exitCode === 0) {
        return new Set(
          proc.stdout
            .toString("utf8")
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        );
      }
    } catch {
      // Fallback if git or origin/main is unavailable
    }
    return new Set();
  }

  test("12. Documentation Triad Coverage Guard: changed projects/*/Code.gs without a matching *_Code.gs.md mirror fail", () => {
    const changed = getChangedRepoFiles();
    const docsDir = path.join(repoRoot, "docs");
    const docFiles = fs.readdirSync(docsDir);
    const unmirrored: string[] = [];
    const projectsRoot = path.join(repoRoot, "projects");
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relCode = `projects/${entry.name}/Code.gs`;
      if (!changed.has(relCode)) continue;
      const codePath = path.join(repoRoot, relCode);
      if (!fs.existsSync(codePath)) continue;
      const normalized = entry.name.toLowerCase().replace(/-/g, "_");
      const hasMirror = docFiles.some((f) => {
        const lower = f.toLowerCase();
        return lower.endsWith("_code.gs.md") && lower.includes(normalized.split("_")[0]!);
      });
      if (!hasMirror) unmirrored.push(entry.name);
    }
    expect(unmirrored).toEqual([]);
  });

  test("13. N+1 Gmail RPC Guard: changed projects/*/Code.gs must not add raw thread.getMessages() calls", () => {
    const changed = getChangedRepoFiles();
    const violations: string[] = [];
    const projectsRoot = path.join(repoRoot, "projects");
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relCode = `projects/${entry.name}/Code.gs`;
      if (!changed.has(relCode)) continue;
      const codePath = path.join(repoRoot, relCode);
      if (!fs.existsSync(codePath)) continue;
      const lines = fs.readFileSync(codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/\.getMessages\s*\(\s*\)/.test(line) && !line.trim().startsWith("//")) {
          violations.push(`${entry.name}/Code.gs:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("14. Batch Append Guard: changed projects/*/Code.gs must not use raw getRange(...).setValues() appends", () => {
    const changed = getChangedRepoFiles();
    const violations: string[] = [];
    const projectsRoot = path.join(repoRoot, "projects");
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relCode = `projects/${entry.name}/Code.gs`;
      if (!changed.has(relCode)) continue;
      const codePath = path.join(repoRoot, relCode);
      if (!fs.existsSync(codePath)) continue;
      const lines = fs.readFileSync(codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/\.getRange\s*\([^)]*(?:startRow|lastRow|appendRow)[^)]*\)\.setValues\s*\(/.test(line) && !line.trim().startsWith("//")) {
          violations.push(`${entry.name}/Code.gs:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("15. Formula-Injection Sanitization Guard: changed projects using batchAppendRows must also use sanitizeCellValue", () => {
    const changed = getChangedRepoFiles();
    const violations: string[] = [];
    const projectsRoot = path.join(repoRoot, "projects");
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relCode = `projects/${entry.name}/Code.gs`;
      if (!changed.has(relCode)) continue;
      const codePath = path.join(repoRoot, relCode);
      if (!fs.existsSync(codePath)) continue;
      const code = fs.readFileSync(codePath, "utf8");
      if (code.includes("batchAppendRows") && !code.includes("sanitizeCellValue")) {
        violations.push(`${entry.name}/Code.gs uses batchAppendRows without sanitizeCellValue`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("16. Execution Budget & PAUSED Gate Guard: gtd-state-machine audit handlers enforce PAUSED and budget checks", () => {
    const code = fs.readFileSync(path.join(repoRoot, "projects/gtd-state-machine/Code.gs"), "utf8");
    for (const fnName of ["runWeeklySubscriptionAudit", "runWeeklyPaidSubscriptionAudit"]) {
      const start = code.indexOf(`function ${fnName}()`);
      expect(start).toBeGreaterThan(-1);
      const nextFn = code.indexOf("\nfunction ", start + 1);
      const body = nextFn === -1 ? code.slice(start) : code.slice(start, nextFn);
      expect(body).toContain("SYSTEM_STATE_MACHINE");
      expect(body).toContain("createExecutionBudget");
      expect(body).toContain("isBudgetExpired_");
    }
  });

  test("17. Telemetry & Alert Wiring Guard: gtd-state-machine audit handlers log Run_Telemetry and raise task alerts", () => {
    const code = fs.readFileSync(path.join(repoRoot, "projects/gtd-state-machine/Code.gs"), "utf8");
    for (const fnName of ["runWeeklySubscriptionAudit", "runWeeklyPaidSubscriptionAudit"]) {
      const start = code.indexOf(`function ${fnName}()`);
      expect(start).toBeGreaterThan(-1);
      const nextFn = code.indexOf("\nfunction ", start + 1);
      const body = nextFn === -1 ? code.slice(start) : code.slice(start, nextFn);
      expect(body).toContain("logRunTelemetry_");
      expect(body).toContain("createTaskAlert");
    }
  });
});
