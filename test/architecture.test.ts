import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import {
  coreDir,
  coreSrcDir,
  createBareVmContext,
  LEAF_SUBSYSTEMS,
  listProjectDirs,
  loadSimulatedGasLibrary,
  ratchetBaselinePath,
  repoRoot,
  stripComments,
} from "./helpers/architecture_helpers";
import { createArchitectureRatchet, type ArchitectureViolation } from "./helpers/architecture_ratchet";
import { createHttpResponse, createUrlFetchAppMock } from "./helpers/gas_mocks";

const ratchet = createArchitectureRatchet({
  repoRoot,
  baselinePath: ratchetBaselinePath,
});

function enforceRatchet(ruleId: string, violations: ArchitectureViolation[]): void {
  const result = ratchet.check(ruleId, violations);
  expect(result.errors).toEqual([]);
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

    for (const subsystem of LEAF_SUBSYSTEMS) {
      expect(gasProxy[subsystem]).toBeDefined();
      expect(typeof gasProxy[subsystem]).toBe("object");
    }

    // Smoke-execute top-level GAS library proxy functions end-to-end
    expect(gasProxy.extractFileId("https://drive.google.com/file/d/1a3FMHki_nWCJarJPmrovlxvMfEEI89KL/view")).toBe(
      "1a3FMHki_nWCJarJPmrovlxvMfEEI89KL",
    );
    expect(gasProxy.sanitizeCellValue("=CMD()")).toBe("'=CMD()");
    expect(gasProxy.parseMetadata('{"schema_v":1,"doc_type":"Policy"}')).toEqual({ schema_v: 1, doc_type: "Policy" });
    expect(gasProxy.isDailyQuotaError(429, "requests per day limit: 0")).toBe(true);
    expect(gasProxy.isAiTaggedInDescription('{"author_type":"ai_generated"}')).toBe(true);
    expect(gasProxy.createExecutionBudget(1000).maxRunTimeMs).toBe(1000);
    expect(Array.isArray(gasProxy.DEFAULT_MODEL_LADDER)).toBe(true);
  });

  test("2. Manifest & Advanced Services: appsscript.json declares every Advanced Service used in core/src", async () => {
    const { sourceByFile } = await loadSimulatedGasLibrary();
    const manifest = JSON.parse(await Bun.file(path.join(coreSrcDir, "appsscript.json")).text());
    const allCoreSource = Object.values(sourceByFile).join("\n");

    expect(manifest.runtimeVersion).toBe("V8");

    const enabledServices: Array<{ userSymbol: string; serviceId: string; version: string }> =
      manifest.dependencies?.enabledAdvancedServices || [];
    const scopes: string[] = manifest.oauthScopes || [];

    if (/\bTasks\.(Tasks|newTask)\b/.test(allCoreSource)) {
      const tasksEntry = enabledServices.find(
        (s) => s.userSymbol === "Tasks" && s.serviceId === "tasks" && s.version === "v1",
      );
      expect(tasksEntry).toBeDefined();
      expect(scopes).toContain("https://www.googleapis.com/auth/tasks");
    }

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

  test("3. Clasp Push Order: filePushOrder includes all core/src scripts with SparkCore.js strictly last", async () => {
    const claspConfig = JSON.parse(await Bun.file(path.join(coreDir, ".clasp.json")).text());
    const filePushOrder: string[] = claspConfig.filePushOrder || [];

    const actualScripts = fs
      .readdirSync(coreSrcDir)
      .filter((f) => /\.(js|gs)$/.test(f))
      .sort();

    expect([...filePushOrder].sort()).toEqual(actualScripts);
    expect(filePushOrder[filePushOrder.length - 1]).toBe("SparkCore.js");
  });

  test("4. Model Hygiene Guard: no deprecated gemini-2.0-* models in DEFAULT_MODEL_LADDER and gemma is excluded", async () => {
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

  test("5. Error Handling Ratchet: silent empty catch blocks fail on touched files and never increase", async () => {
    const emptyCatchRe = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
    const violations: ArchitectureViolation[] = [];
    const targets: string[] = [];
    for (const f of fs.readdirSync(coreSrcDir)) {
      if (/\.(js|gs)$/.test(f)) targets.push(path.join(coreSrcDir, f));
    }
    for (const proj of listProjectDirs()) {
      if (fs.existsSync(proj.codePath)) targets.push(proj.codePath);
    }
    for (const filePath of targets) {
      const rel = path.relative(repoRoot, filePath).replace(/\\/g, "/");
      const content = fs.readFileSync(filePath, "utf8");
      for (const match of content.matchAll(emptyCatchRe)) {
        const idx = match.index ?? 0;
        const lineNum = content.slice(0, idx).split(/\r?\n/).length;
        violations.push({
          file: rel,
          line: lineNum,
          message: `Silent empty catch block: ${match[0].replace(/\s+/g, " ").trim()}`,
        });
      }
    }
    enforceRatchet("no-silent-empty-catch", violations);
  });

  test("6. Leaf Subsystem Isolation & Acyclicity: leaf modules never reference sibling subsystems or SparkCore", () => {
    const violations: string[] = [];
    for (const sub of LEAF_SUBSYSTEMS) {
      const filePath = path.join(coreSrcDir, `${sub}.js`);
      const stripped = stripComments(fs.readFileSync(filePath, "utf8"));
      const forbidden = ["SparkCore", ...LEAF_SUBSYSTEMS.filter((other) => other !== sub)];
      for (const symbol of forbidden) {
        const re = new RegExp(`\\b${symbol}\\b`);
        if (re.test(stripped)) {
          violations.push(`core/src/${sub}.js references forbidden sibling/facade symbol "${symbol}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("7. Single-Symbol IIFE Encapsulation & No Top-Level const/let: leaf files expose exactly one var binding", () => {
    const violations: string[] = [];
    for (const sub of LEAF_SUBSYSTEMS) {
      const lines = fs.readFileSync(path.join(coreSrcDir, `${sub}.js`), "utf8").split(/\r?\n/);
      const topVars: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/^(const|let)\s+/.test(line)) {
          violations.push(`core/src/${sub}.js:${i + 1}: top-level const/let forbidden in GAS library`);
        }
        if (/^function\s+/.test(line)) {
          violations.push(`core/src/${sub}.js:${i + 1}: stray top-level function outside IIFE`);
        }
        const varMatch = line.match(/^var\s+([A-Za-z_$][\w$]*)\b/);
        if (varMatch) topVars.push(varMatch[1]!);
      }
      if (topVars.length !== 1 || topVars[0] !== sub) {
        violations.push(`core/src/${sub}.js: expected single top-level var "${sub}", got [${topVars.join(", ")}]`);
      }
    }

    const facadeLines = fs.readFileSync(path.join(coreSrcDir, "SparkCore.js"), "utf8").split(/\r?\n/);
    for (let i = 0; i < facadeLines.length; i++) {
      if (/^(const|let)\s+/.test(facadeLines[i]!)) {
        violations.push(`core/src/SparkCore.js:${i + 1}: top-level const/let forbidden in GAS library`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("8. Dual-Runtime Purity & Bare-VM Loadability: core/src loads with zero GAS globals and no Node/Bun-only APIs", async () => {
    const violations: string[] = [];
    const forbiddenPatterns: Array<[string, RegExp]> = [
      ["ESM import", /^\s*import\s+/m],
      ["ESM export", /^\s*export\s+/m],
      ["Node process global", /\bprocess\./],
      ["Node Buffer global", /\bBuffer\./],
      ["Bun global", /\bBun\./],
      ["setTimeout/setInterval", /\b(?:setTimeout|setInterval)\s*\(/],
      ["global fetch()", /(?:^|[^.\w])fetch\s*\(/],
    ];

    for (const file of fs.readdirSync(coreSrcDir).filter((f) => /\.js$/.test(f))) {
      const src = fs.readFileSync(path.join(coreSrcDir, file), "utf8");
      const stripped = stripComments(src);

      for (const [label, re] of forbiddenPatterns) {
        if (re.test(stripped)) {
          violations.push(`core/src/${file}: contains forbidden ${label}`);
        }
      }
      if (!/if\s*\(\s*typeof\s+module\s*!==\s*["']undefined["']\s*&&\s*module\.exports\s*\)/.test(src)) {
        violations.push(`core/src/${file}: missing guarded CommonJS module.exports`);
      }
      for (const reqMatch of stripped.matchAll(/\brequire\s*\(/g)) {
        const idx = reqMatch.index ?? 0;
        const precedingWindow = stripped.slice(Math.max(0, idx - 200), idx);
        if (!/typeof\s+require\s*!==\s*["']undefined["']/.test(precedingWindow)) {
          const lineNum = stripped.slice(0, idx).split(/\r?\n/).length;
          violations.push(`core/src/${file}:${lineNum}: unguarded require() call (will throw in GAS)`);
        }
      }
    }
    expect(violations).toEqual([]);

    const claspConfig = JSON.parse(await Bun.file(path.join(coreDir, ".clasp.json")).text());
    const filePushOrder: string[] = claspConfig.filePushOrder || [];
    const bareCtx = createBareVmContext();
    for (const file of filePushOrder) {
      const src = fs.readFileSync(path.join(coreSrcDir, file), "utf8");
      expect(() => vm.runInContext(src, bareCtx, { filename: file })).not.toThrow();
    }

    const reverseCtx = createBareVmContext();
    const reversedOrder = ["SparkCore.js", ...filePushOrder.filter((f) => f !== "SparkCore.js")];
    for (const file of reversedOrder) {
      const src = fs.readFileSync(path.join(coreSrcDir, file), "utf8");
      vm.runInContext(src, reverseCtx, { filename: file });
    }
    for (const sub of LEAF_SUBSYSTEMS) {
      expect(reverseCtx.SparkCore[sub]).toBeDefined();
    }
  });

  test("9. 4-Way Entrypoint Parity: subsystem functions, GAS top-level, SparkCore facade, core/index.js, and index.ts stay in sync", async () => {
    const { context, gasProxy } = await loadSimulatedGasLibrary();
    const coreCjs = require(path.join(coreDir, "index.js"));
    const tsEntry = await import(path.join(repoRoot, "index.ts"));

    const expectedEntryKeys = ["SparkCore", ...LEAF_SUBSYSTEMS].sort();
    expect(Object.keys(coreCjs).sort()).toEqual(expectedEntryKeys);
    expect(Object.keys(tsEntry).filter((k) => k !== "default").sort()).toEqual(expectedEntryKeys);

    // Verify lazy getters on core/index.js and index.ts resolve to non-null objects
    for (const key of expectedEntryKeys) {
      expect(coreCjs[key]).toBeTruthy();
      expect(typeof coreCjs[key]).toBe("object");
      expect(tsEntry[key]).toBeTruthy();
      expect(typeof tsEntry[key]).toBe("object");
    }

    const missingFromFacade: string[] = [];
    const missingFromGas: string[] = [];
    for (const sub of LEAF_SUBSYSTEMS) {
      const mod = context[sub];
      for (const [key, val] of Object.entries(mod)) {
        if (typeof val !== "function") continue;
        if (typeof context.SparkCore[key] !== "function") {
          missingFromFacade.push(`${sub}.${key}`);
        }
        if (typeof gasProxy[key] !== "function") {
          missingFromGas.push(`${sub}.${key}`);
        }
      }
    }
    expect(missingFromFacade).toEqual([]);
    expect(missingFromGas).toEqual([]);
  });

  test("10. Facade Delegation & Missing-Subsystem Contract: every SparkCore wrapper matches arity and throws ReferenceError when backing subsystem is absent", async () => {
    const { context } = await loadSimulatedGasLibrary();

    const arityMismatches: string[] = [];
    const mappedMethods: Array<{ name: string; subsystem: string }> = [];
    for (const sub of LEAF_SUBSYSTEMS) {
      for (const [key, val] of Object.entries(context[sub])) {
        if (typeof val !== "function") continue;
        mappedMethods.push({ name: key, subsystem: sub });
        const wrapper = context.SparkCore[key];
        if (typeof wrapper === "function" && wrapper.length !== (val as Function).length) {
          arityMismatches.push(
            `${key}: SparkCore wrapper arity=${wrapper.length} vs ${sub}.${key} arity=${(val as Function).length}`,
          );
        }
      }
    }
    expect(arityMismatches).toEqual([]);

    const isolatedCtx = createBareVmContext();
    vm.runInContext(fs.readFileSync(path.join(coreSrcDir, "SparkCore.js"), "utf8"), isolatedCtx, {
      filename: "SparkCore.js",
    });

    const missingThrow: string[] = [];
    for (const { name } of mappedMethods) {
      try {
        isolatedCtx[name]();
        missingThrow.push(`${name}: did not throw ReferenceError when subsystem missing`);
      } catch (err: any) {
        if (!(err instanceof isolatedCtx.ReferenceError)) {
          missingThrow.push(`${name}: threw ${err?.constructor?.name || typeof err} instead of ReferenceError`);
        }
      }
    }
    expect(missingThrow).toEqual([]);
  });

  test("11. Core API Key Transport & Safe UrlFetchApp Guard: header-only auth, per-call muteHttpExceptions, and allowlisted origin", () => {
    const violations: string[] = [];
    for (const file of fs.readdirSync(coreSrcDir).filter((f) => /\.js$/.test(f))) {
      const src = fs.readFileSync(path.join(coreSrcDir, file), "utf8");
      const stripped = stripComments(src);
      const lines = stripped.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/[?&]key=/.test(line)) {
          violations.push(`core/src/${file}:${i + 1}: API key in URL query string (must use x-goog-api-key header)`);
        }
        const urlMatches = line.match(/https?:\/\/[^\s"'`)]+/g);
        if (urlMatches) {
          for (const url of urlMatches) {
            if (!url.startsWith("https://generativelanguage.googleapis.com/")) {
              violations.push(`core/src/${file}:${i + 1}: non-allowlisted outbound URL ${url}`);
            }
          }
        }
      }
      for (const callMatch of stripped.matchAll(/UrlFetchApp\.fetch\s*\(\s*[^,]+,\s*([\s\S]*?)\)/g)) {
        const idx = callMatch.index ?? 0;
        const optsArg = callMatch[1]!.trim();
        const lineNum = stripped.slice(0, idx).split(/\r?\n/).length;
        if (optsArg.startsWith("{")) {
          if (!/muteHttpExceptions\s*:\s*true/.test(optsArg)) {
            violations.push(`core/src/${file}:${lineNum}: UrlFetchApp.fetch inline options missing muteHttpExceptions: true`);
          }
        } else if (/^[A-Za-z_$][\w$]*$/.test(optsArg)) {
          const defRe = new RegExp(`(?:const|let|var)\\s+${optsArg}\\s*=\\s*\\{[\\s\\S]*?\\};`);
          const preceding = stripped.slice(0, idx);
          const defMatch = preceding.match(defRe);
          if (!defMatch || !/muteHttpExceptions\s*:\s*true/.test(defMatch[0])) {
            violations.push(`core/src/${file}:${lineNum}: UrlFetchApp.fetch options "${optsArg}" missing muteHttpExceptions: true`);
          }
        } else {
          violations.push(
            `core/src/${file}:${lineNum}: UrlFetchApp.fetch options argument could not be verified for muteHttpExceptions: true`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("12. Core GAS Runtime Trap Banlist: no Google Docs createFile trap, no v3 modifiedTime, no raw PDF binary dump, formula-safe batch appends", async () => {
    const violations: string[] = [];
    for (const file of fs.readdirSync(coreSrcDir).filter((f) => /\.js$/.test(f))) {
      const stripped = stripComments(fs.readFileSync(path.join(coreSrcDir, file), "utf8"));

      if (/\.createFile\s*\([^)]*MimeType\.GOOGLE_DOCS/.test(stripped)) {
        violations.push(`core/src/${file}: uses DriveApp createFile with MimeType.GOOGLE_DOCS (use DocumentApp.create + moveTo)`);
      }
      if (/searchFiles\s*\([^)]*modifiedTime/.test(stripped)) {
        violations.push(`core/src/${file}: uses Drive v3 modifiedTime in DriveApp.searchFiles (must use modifiedDate)`);
      }
    }
    expect(violations).toEqual([]);

    // Interface-level check: PDF snippet extraction never dumps raw binary via getBlob().getDataAsString()
    const { gasProxy } = await loadSimulatedGasLibrary();
    let pdfBlobRead = false;
    const pdfSnippet = gasProxy.extractFileTextSnippet({
      getMimeType: () => "application/pdf",
      getName: () => "Rulebook.pdf",
      getBlob: () => ({
        getDataAsString: () => {
          pdfBlobRead = true;
          throw new Error("Raw PDF binary dump forbidden");
        },
      }),
    });
    expect(pdfBlobRead).toBe(false);
    expect(pdfSnippet).toBe("Rulebook.pdf");

    // Interface-level check: batchAppendRows sanitizes formula-injection triggers before writing
    const writtenChunks: any[][][] = [];
    const stubSheet = {
      getLastRow: () => 1,
      getMaxRows: () => 10,
      getMaxColumns: () => 10,
      getRange: () => ({
        setValues: (rows: any[][]) => {
          writtenChunks.push(rows);
        },
      }),
    };
    gasProxy.batchAppendRows(stubSheet, [["=SUM(A1)", "+1+2", "-cmd", "@foo", "safe"]]);
    expect(writtenChunks).toEqual([[["'=SUM(A1)", "'+1+2", "'-cmd", "'@foo", "safe"]]]);
  });

  test("13. Model Ladder Ordering & Priority Invariants: no models/ prefix, monotonic PRIORITY_MAP, Flash-first discovery", async () => {
    const { gasProxy } = await loadSimulatedGasLibrary();
    const ladder: string[] = gasProxy.GeminiFleet.DEFAULT_MODEL_LADDER;
    const priorityMap: Record<string, number> = gasProxy.GeminiFleet.PRIORITY_MAP;

    expect(ladder.every((m) => !m.startsWith("models/"))).toBe(true);
    expect(Object.keys(priorityMap)).toEqual(ladder);

    for (let i = 1; i < ladder.length; i++) {
      expect(priorityMap[ladder[i]!]!).toBeGreaterThan(priorityMap[ladder[i - 1]!]!);
    }

    const { context } = await loadSimulatedGasLibrary({
      UrlFetchApp: createUrlFetchAppMock(() =>
        createHttpResponse(200, {
          models: [
            { name: "models/gemini-99-pro", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-99-flash", supportedGenerationMethods: ["generateContent"] },
          ],
        }),
      ),
    });
    const discovered: string[] = context.GeminiFleet.discoverAvailableModels("test-key", { bypassCache: true });
    expect(discovered.indexOf("gemini-99-flash")).toBeLessThan(discovered.indexOf("gemini-99-pro"));
  });

  test("14. Shared State Key & Provenance Marker Namespacing: no colliding CacheService/ScriptProperties keys across subsystems", () => {
    const keyOwners = new Map<string, Set<string>>();
    const registerKey = (key: string, file: string) => {
      const owners = keyOwners.get(key) || new Set<string>();
      owners.add(file);
      keyOwners.set(key, owners);
    };

    const keyCallRe = /\.(?:get|put|remove|getProperty|setProperty|deleteProperty)\s*\(\s*["']([^"']+)["']/g;
    const keyConstRe = /(?:cacheKey|spoolKeyPrefix)\s*=\s*[^\n;]*?["']([A-Z][A-Z0-9_]+)["']/g;

    for (const sub of LEAF_SUBSYSTEMS) {
      const file = `core/src/${sub}.js`;
      const stripped = stripComments(fs.readFileSync(path.join(coreSrcDir, `${sub}.js`), "utf8"));
      for (const m of stripped.matchAll(keyCallRe)) registerKey(m[1]!, file);
      for (const m of stripped.matchAll(keyConstRe)) registerKey(m[1]!, file);
    }

    expect(keyOwners.size).toBeGreaterThanOrEqual(3);

    const collisions: string[] = [];
    const entries = [...keyOwners.entries()];
    for (let i = 0; i < entries.length; i++) {
      const [keyA, ownersA] = entries[i]!;
      if (ownersA.size > 1) {
        collisions.push(`Exact state key "${keyA}" shared across multiple subsystems: ${[...ownersA].join(", ")}`);
      }
      for (let j = i + 1; j < entries.length; j++) {
        const [keyB, ownersB] = entries[j]!;
        const distinctFiles = [...ownersA].some((f) => !ownersB.has(f));
        if (distinctFiles && (keyA.startsWith(keyB) || keyB.startsWith(keyA))) {
          collisions.push(
            `Overlapping state key prefixes "${keyA}" (${[...ownersA].join(",")}) and "${keyB}" (${[...ownersB].join(",")})`,
          );
        }
      }
    }
    expect(collisions).toEqual([]);
  });

  test("15. Execution Budget & Bounded-Loop Invariants: default budget < 300s and pagination/traversal terminate under infinite loops", async () => {
    let modelFetchCalls = 0;
    let taskListCalls = 0;
    const { context, gasProxy } = await loadSimulatedGasLibrary({
      UrlFetchApp: createUrlFetchAppMock(() => {
        modelFetchCalls++;
        return createHttpResponse(200, {
          models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }],
          nextPageToken: "infinite-token",
        });
      }),
      Tasks: {
        newTask: () => ({}),
        Tasks: {
          list: () => {
            taskListCalls++;
            return { items: [], nextPageToken: "infinite-token" };
          },
          insert: (t: any) => ({ id: "t1", ...t }),
        },
      },
    });

    expect(gasProxy.Harness.DEFAULT_MAX_RUNTIME_MS).toBeGreaterThan(0);
    expect(gasProxy.Harness.DEFAULT_MAX_RUNTIME_MS).toBeLessThanOrEqual(300000);

    // Interface-level pagination cap checks (must terminate even when nextPageToken never clears)
    context.GeminiFleet.discoverAvailableModels("test-key", { bypassCache: true });
    expect(modelFetchCalls).toBeGreaterThan(0);
    expect(modelFetchCalls).toBeLessThanOrEqual(10);

    context.Harness.upsertAlertTask("BOUND_TEST", "Title", "Notes");
    expect(taskListCalls).toBeGreaterThan(0);
    expect(taskListCalls).toBeLessThanOrEqual(10);

    // Interface-level cyclic folder graph check (must terminate without infinite recursion)
    const cyclicFolder: any = {
      getId: () => "folder-cycle-1",
      getFiles: () => ({ hasNext: () => false }),
      getFolders: () => {
        let emitted = false;
        return {
          hasNext: () => !emitted,
          next: () => {
            emitted = true;
            return cyclicFolder;
          },
        };
      },
    };
    expect(context.DriveUtils.crawlFolderTree(cyclicFolder, { maxDepth: 5, maxFiles: 10 })).toEqual([]);
  });

  // =========================================================================
  // SPARKCORE RATCHETED ARCHITECTURAL GUARDS (TOUCH-TO-FIX + NO REGRESSION)
  // =========================================================================

  test("16. GAS Private Symbol Naming Ratchet: top-level internal helpers in core/src must use trailing _, not leading _", () => {
    const violations: ArchitectureViolation[] = [];
    for (const file of fs.readdirSync(coreSrcDir).filter((f) => /\.(js|gs)$/.test(f))) {
      const rel = `core/src/${file}`;
      const lines = fs.readFileSync(path.join(coreSrcDir, file), "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const fnMatch = line.match(/^function\s+(_[A-Za-z0-9_$]*)\s*\(/);
        if (fnMatch && !fnMatch[1]!.endsWith("_")) {
          violations.push({
            file: rel,
            line: i + 1,
            message: `Top-level function "${fnMatch[1]}" uses leading "_" (GAS only hides trailing "_" from library namespace)`,
          });
        }
        const varMatch = line.match(/^var\s+(_[A-Za-z0-9_$]*)\b/);
        if (varMatch && !varMatch[1]!.endsWith("_")) {
          violations.push({
            file: rel,
            line: i + 1,
            message: `Top-level var "${varMatch[1]}" uses leading "_" (GAS only hides trailing "_" from library namespace)`,
          });
        }
      }
    }
    enforceRatchet("sparkcore-gas-private-underscore", violations);
  });

  test("17. Immutable Top-Level Constants Ratchet: top-level array/object exports in SparkCore.js must be Object.freeze'd", async () => {
    const { gasProxy } = await loadSimulatedGasLibrary();
    const sparkCoreLines = fs.readFileSync(path.join(coreSrcDir, "SparkCore.js"), "utf8").split(/\r?\n/);
    const violations: ArchitectureViolation[] = [];

    for (let i = 0; i < sparkCoreLines.length; i++) {
      const m = sparkCoreLines[i]!.match(/^var\s+([A-Za-z_$][\w$]*)\b/);
      if (!m) continue;
      const name = m[1]!;
      if (name === "SparkCore" || name.startsWith("_") || name.endsWith("_")) continue;
      const val = gasProxy[name];
      if (val !== null && typeof val === "object" && !Object.isFrozen(val)) {
        violations.push({
          file: "core/src/SparkCore.js",
          line: i + 1,
          message: `Top-level "${name}" is mutable (wrap with Object.freeze to protect shared GAS library state)`,
        });
      }
    }
    enforceRatchet("sparkcore-immutable-top-level-constants", violations);
  });

  test("18. Core Manifest Service & Scope Completeness Ratchet: core/src/appsscript.json declares every GAS service used in core/src", () => {
    const manifestPath = path.join(coreSrcDir, "appsscript.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const scopes = new Set<string>(manifest.oauthScopes || []);
    const enabledServices = new Set<string>(
      ((manifest.dependencies && manifest.dependencies.enabledAdvancedServices) || []).map((s: any) =>
        String(s.serviceId || "").toLowerCase(),
      ),
    );

    const allCoreCode = fs
      .readdirSync(coreSrcDir)
      .filter((f) => /\.js$/.test(f))
      .map((f) => stripComments(fs.readFileSync(path.join(coreSrcDir, f), "utf8")))
      .join("\n");

    const violations: ArchitectureViolation[] = [];
    const relManifest = "core/src/appsscript.json";

    const serviceScopeChecks: Array<{ label: string; pattern: RegExp; anyOfScopes: string[] }> = [
      {
        label: "SlidesApp",
        pattern: /\bSlidesApp\./,
        anyOfScopes: [
          "https://www.googleapis.com/auth/presentations",
          "https://www.googleapis.com/auth/presentations.readonly",
        ],
      },
      {
        label: "GmailApp.sendEmail",
        pattern: /\bGmailApp\.sendEmail\b/,
        anyOfScopes: [
          "https://www.googleapis.com/auth/gmail.send",
          "https://www.googleapis.com/auth/gmail.modify",
          "https://mail.google.com/",
        ],
      },
    ];

    for (const check of serviceScopeChecks) {
      if (check.pattern.test(allCoreCode) && !check.anyOfScopes.some((s) => scopes.has(s))) {
        violations.push({
          file: relManifest,
          message: `core/src uses ${check.label} but appsscript.json omits required scope (${check.anyOfScopes.join(" or ")})`,
        });
      }
    }

    if (/\bDrive\.Files\./.test(allCoreCode) && !enabledServices.has("drive")) {
      violations.push({
        file: relManifest,
        message: "core/src uses Drive.Files Advanced Service but appsscript.json omits enabledAdvancedServices entry for drive",
      });
    }

    enforceRatchet("core-manifest-service-scope-parity", violations);
  });

  test("19. Execution Budget & PAUSED Gate Guard: gtd-state-machine audit runner enforces PAUSED and budget checks", () => {
    const code = fs.readFileSync(path.join(repoRoot, "projects/gtd-state-machine/Code.js"), "utf8");
    const start = code.indexOf("function runWeeklyAudit_(policy)");
    expect(start).toBeGreaterThan(-1);
    const nextFn = code.indexOf("\nfunction ", start + 1);
    const body = nextFn === -1 ? code.slice(start) : code.slice(start, nextFn);
    expect(body).toContain("SYSTEM_STATE_MACHINE");
    expect(body).toContain("createExecutionBudget");
    expect(body).toContain("isBudgetExpired_");
    for (const fnName of ["runWeeklySubscriptionAudit", "runWeeklyPaidSubscriptionAudit"]) {
      const fnStart = code.indexOf(`function ${fnName}()`);
      expect(fnStart).toBeGreaterThan(-1);
      const fnNext = code.indexOf("\nfunction ", fnStart + 1);
      const fnBody = fnNext === -1 ? code.slice(fnStart) : code.slice(fnStart, fnNext);
      expect(fnBody).toContain(`SparkCore.Harness.withScriptLock(${fnName}_`);
      const helperStart = code.indexOf(`function ${fnName}_()`);
      expect(helperStart).toBeGreaterThan(-1);
      const helperNext = code.indexOf("\nfunction ", helperStart + 1);
      const helperBody = helperNext === -1 ? code.slice(helperStart) : code.slice(helperStart, helperNext);
      expect(helperBody).toContain("runWeeklyAudit_(");
    }
  });

  test("20. Telemetry & Alert Wiring Guard: gtd-state-machine audit runner logs Run_Telemetry and raises task alerts", () => {
    const code = fs.readFileSync(path.join(repoRoot, "projects/gtd-state-machine/Code.js"), "utf8");
    const start = code.indexOf("function runWeeklyAudit_(policy)");
    expect(start).toBeGreaterThan(-1);
    const nextFn = code.indexOf("\nfunction ", start + 1);
    const body = nextFn === -1 ? code.slice(start) : code.slice(start, nextFn);
    expect(body).toContain("logRunTelemetry_");
    expect(body).toContain("createTaskAlert");
    const telStart = code.indexOf("function logRunTelemetry_(entry)");
    expect(telStart).toBeGreaterThan(-1);
    const telNext = code.indexOf("\nfunction ", telStart + 1);
    const telBody = telNext === -1 ? code.slice(telStart) : code.slice(telStart, telNext);
    expect(telBody).toContain("SparkCore.Harness.logRunTelemetry(");
  });

  test("21. Structural-Assertion Locality Guard: runWeeklyAudit_ guardrail checks live solely in architecture.test.ts", () => {
    const gtdTestSource = fs.readFileSync(path.join(repoRoot, "test/gtd_state_machine.test.ts"), "utf8");
    expect(gtdTestSource).not.toContain("function runWeeklyAudit_(policy)");
    expect(gtdTestSource).not.toContain("runWeeklyAudit_");
  });

  test("22. Docs Line-Ending & Line-1 Hygiene Guard: Entity_Extraction docs have no CRLF or trailing whitespace on line 1", () => {
    const targets = [
      "docs/Entity_Extraction_Automation_Code.gs.md",
      "docs/Entity_Extraction_QA_Procedures.md",
    ];
    for (const rel of targets) {
      const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      expect(content.startsWith("\uFEFF")).toBe(false);
      const firstLine = content.split("\n")[0] ?? "";
      expect(firstLine.endsWith("\r")).toBe(false);
      expect(firstLine).toBe(firstLine.trimEnd());
    }
  });

  test("23. Index Section 3 Category Numbering Guard: numbered category headings in 00_GEMINI_SPARK_INDEX.md are unique or share a Section 2 subgraph", () => {
    const content = fs.readFileSync(path.join(repoRoot, "docs/00_GEMINI_SPARK_INDEX.md"), "utf8");
    const sec2Start = content.indexOf("## 2.");
    const sec3Start = content.indexOf("## 3.");
    const sec4Start = content.indexOf("## 4.");
    expect(sec2Start).toBeGreaterThan(-1);
    expect(sec3Start).toBeGreaterThan(sec2Start);
    expect(sec4Start).toBeGreaterThan(sec3Start);

    const sec2 = content.slice(sec2Start, sec3Start);
    const sec3 = content.slice(sec3Start, sec4Start);

    const subgraphTitles = new Map<string, string>();
    for (const m of sec2.matchAll(/subgraph\s+\w+\["(\d+)\.\s*([^"]+)"\]/g)) {
      subgraphTitles.set(m[1]!, m[2]!);
    }

    const labelsByNumber = new Map<string, Set<string>>();
    for (const m of sec3.matchAll(/^\|\s*\*\*(\d+)\.\s*([^*]+?)\*\*\s*\|/gm)) {
      const num = m[1]!;
      const label = m[2]!.trim();
      const set = labelsByNumber.get(num) ?? new Set<string>();
      set.add(label);
      labelsByNumber.set(num, set);
    }

    expect(labelsByNumber.size).toBeGreaterThan(0);

    const conflicts: string[] = [];
    for (const [num, labels] of labelsByNumber.entries()) {
      if (labels.size <= 1) continue;
      const subgraphTitle = subgraphTitles.get(num) ?? "";
      const unmatched = [...labels].filter((label) => !subgraphTitle.includes(label));
      if (unmatched.length > 0) {
        conflicts.push(`Category ${num} has conflicting labels: ${[...labels].join(", ")}`);
      }
    }
    expect(conflicts).toEqual([]);
  });

  test("GTD processInboxThread_ does not call GmailApp.getUserLabelByName directly", () => {
    const gtdCode = fs.readFileSync(path.join(repoRoot, "projects/gtd-state-machine/Code.js"), "utf8");
    const match = gtdCode.match(/function processInboxThread_\([^)]*\)\s*\{[\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    expect(match![0]).not.toContain("GmailApp.getUserLabelByName(");
  });

  test("24. Discontinuous Status Update Batching Guard: syncApprovedTagsFromSheet and applyApprovedTaxonomyMerges use getRangeList()", () => {
    const driveTagging = fs.readFileSync(path.join(repoRoot, "projects/drive-tagging/Code.js"), "utf8");
    const writingStyle = fs.readFileSync(path.join(repoRoot, "projects/writing-style-index/Code.js"), "utf8");

    const syncTagsStart = driveTagging.indexOf("function syncApprovedTagsFromSheet_(");
    expect(syncTagsStart).toBeGreaterThan(-1);
    const syncTagsBody = driveTagging.slice(syncTagsStart, driveTagging.indexOf("\nfunction ", syncTagsStart + 1));
    expect(syncTagsBody).toContain("getRangeList(");
    expect(syncTagsBody).not.toMatch(/getRange\([^)]*\)\.setValue\(/);

    const mergeStart = writingStyle.indexOf("function applyApprovedTaxonomyMerges(");
    expect(mergeStart).toBeGreaterThan(-1);
    const mergeBody = writingStyle.slice(mergeStart, writingStyle.indexOf("\nfunction ", mergeStart + 1));
    expect(mergeBody).toContain("getRangeList(");
    expect(mergeBody).not.toMatch(/getRange\([^)]*\)\.setValue\(/);
  });

  test("25. Script Lock Guard: mutating pipelines use SparkCore.Harness.withScriptLock", () => {
    const guardedPipelines = [
      "drive-tagging",
      "knowledge-graph-ingestion",
      "receipts-ingestion",
      "gtd-state-machine",
    ];
    for (const pipeline of guardedPipelines) {
      const code = fs.readFileSync(path.join(repoRoot, "projects", pipeline, "Code.js"), "utf8");
      expect(code).toContain("SparkCore.Harness.withScriptLock(");
    }
  });

  test("26. Writing Style Index ID Normalization Locality Guard: reuse normalizeCorpusEntryId", () => {
    const code = fs.readFileSync(path.join(repoRoot, "projects", "writing-style-index", "Code.js"), "utf8");
    const gmailRegexMatches = code.split("mail\\.google\\.com\\/.*#all\\/").length - 1;
    expect(gmailRegexMatches).toBe(1);
    expect(code).toContain("function normalizeCorpusEntryId(");
    for (const fn of ["remediateStyleIndexSheet(", "getIndexedFileIds("]) {
      const start = code.indexOf("function " + fn);
      expect(start).toBeGreaterThan(-1);
      const body = code.slice(start, code.indexOf("\nfunction ", start + 1));
      expect(body).toContain("normalizeCorpusEntryId(");
    }
  });

  test("27. Writing Style Index Pacing Seam Guard: evaluateAndRouteTextEntry does not sleep directly", () => {
    const code = fs.readFileSync(path.join(repoRoot, "projects", "writing-style-index", "Code.js"), "utf8");
    const start = code.indexOf("function evaluateAndRouteTextEntry(");
    expect(start).toBeGreaterThan(-1);
    const nextFn = code.indexOf("\nfunction ", start + 1);
    const body = nextFn === -1 ? code.slice(start) : code.slice(start, nextFn);
    expect(body).not.toContain("Utilities.sleep(");
  });
});
