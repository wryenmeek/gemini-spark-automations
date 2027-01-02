import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import {
  collectConsumerScriptFiles,
  coreDir,
  listProjectDirs,
  loadSimulatedGasLibrary,
  ratchetBaselinePath,
  repoRoot,
} from "./helpers/architecture_helpers";
import { createArchitectureRatchet, type ArchitectureViolation } from "./helpers/architecture_ratchet";

const ratchet = createArchitectureRatchet({
  repoRoot,
  baselinePath: ratchetBaselinePath,
});

function enforceRatchet(ruleId: string, violations: ArchitectureViolation[]): void {
  const result = ratchet.check(ruleId, violations);
  expect(result.errors).toEqual([]);
}

describe("Consumer Pipeline Architecture Guardrails", () => {
  test("1. Consumer Contract Integrity: every SparkCore.<member> call across consumer projects resolves on GAS proxy", async () => {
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

  test("2. Dynamic Model Ladder Guard: consumer projects do not bypass SparkCore.GeminiFleet with direct :generateContent calls", () => {
    const violations: string[] = [];
    for (const proj of listProjectDirs()) {
      if (!fs.existsSync(proj.codePath)) continue;
      const lines = fs.readFileSync(proj.codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.includes(":generateContent")) {
          violations.push(`${proj.name}/Code.js:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("2b. Decisions API Seam Guard: consumer projects do not bypass SparkCore.callDecisionsAPI with direct /v1beta/decisions calls", () => {
    const violations: string[] = [];
    for (const proj of listProjectDirs()) {
      if (!fs.existsSync(proj.codePath)) continue;
      const lines = fs.readFileSync(proj.codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const trimmed = line.trim();
        if (
          line.includes("/v1beta/decisions") &&
          !trimmed.startsWith("//") &&
          !trimmed.startsWith("*") &&
          !trimmed.startsWith("/*")
        ) {
          violations.push(`${proj.name}/Code.js:${i + 1}: ${trimmed}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("3. Doc/Code Mirror & BOM Guard: synced docs match Code.js and carry no UTF-8 BOM", () => {
    const pairs: Array<[string, string]> = [
      ["projects/receipts-ingestion/Code.js", "docs/Receipts_Ingestion_Automation_Code.gs.md"],
      ["projects/drive-tagging/Code.js", "docs/Drive_Tagging_Automation_Code.gs.md"],
      ["projects/knowledge-graph-ingestion/Code.js", "docs/Knowledge_Graph_Automation_Code.gs.md"],
      ["projects/writing-style-index/Code.js", "docs/Writing_Style_Index_Automation_Code.gs.md"],
      ["projects/gtd-state-machine/Code.js", "docs/GTD_State_Machine_Automation_Code.gs.md"],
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

  test("4. Consumer Manifest Parity: projects/*/appsscript.json declares Advanced Services used in Code.js", () => {
    const servicePatterns: Array<[string, RegExp]> = [
      ["drive", /\bDrive\.[A-Z]/],
      ["gmail", /\bGmail\.[A-Z]/],
      ["calendar", /\bCalendar\.[A-Z]/],
      ["tasks", /\bTasks\.[A-Z]/],
      ["sheets", /\bSheets\.[A-Z]/],
    ];
    const missing: string[] = [];
    for (const proj of listProjectDirs()) {
      if (!fs.existsSync(proj.codePath) || !fs.existsSync(proj.manifestPath)) continue;
      const code = fs.readFileSync(proj.codePath, "utf8");
      const manifest = JSON.parse(fs.readFileSync(proj.manifestPath, "utf8"));
      const enabled = new Set<string>(
        ((manifest.dependencies && manifest.dependencies.enabledAdvancedServices) || []).map((s: any) =>
          String(s.serviceId || "").toLowerCase(),
        ),
      );
      for (const [serviceId, pattern] of servicePatterns) {
        if (pattern.test(code) && !enabled.has(serviceId)) {
          missing.push(`${proj.name}: uses ${serviceId} Advanced Service but omits it from appsscript.json`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test("5. Deployment & Project Inventory Sync: every projects/* dir has Code.js, appsscript.json, deploy.sh entry, and canonical SparkCore libraryId", () => {
    const coreClasp = JSON.parse(fs.readFileSync(path.join(coreDir, ".clasp.json"), "utf8"));
    const canonicalLibraryId: string = coreClasp.scriptId;
    const deploySh = fs.readFileSync(path.join(repoRoot, "deploy.sh"), "utf8");

    const violations: string[] = [];
    for (const proj of listProjectDirs()) {
      if (!fs.existsSync(proj.codePath)) violations.push(`projects/${proj.name}: missing Code.js`);
      if (!fs.existsSync(proj.manifestPath)) {
        violations.push(`projects/${proj.name}: missing appsscript.json`);
        continue;
      }
      if (!deploySh.includes(`"${proj.name}"`)) {
        violations.push(`projects/${proj.name}: not registered in deploy.sh`);
      }

      const manifest = JSON.parse(fs.readFileSync(proj.manifestPath, "utf8"));
      if (manifest.runtimeVersion !== "V8") {
        violations.push(`${proj.relManifest}: runtimeVersion must be V8`);
      }
      const lib = (manifest.dependencies?.libraries || []).find((l: any) => l.userSymbol === "SparkCore");
      if (!lib) {
        violations.push(`${proj.relManifest}: missing SparkCore library dependency`);
      } else if (lib.libraryId !== canonicalLibraryId) {
        violations.push(`${proj.relManifest}: SparkCore libraryId ${lib.libraryId} !== ${canonicalLibraryId}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("6. Documentation Triad Coverage Guard: changed projects/*/Code.js without a matching *_Code.gs.md mirror fail", () => {
    const changed = ratchet.changedFiles();
    const docsDir = path.join(repoRoot, "docs");
    const docFiles = fs.readdirSync(docsDir);
    const unmirrored: string[] = [];
    for (const proj of listProjectDirs()) {
      if (!changed.has(proj.relCode) || !fs.existsSync(proj.codePath)) continue;
      const normalized = proj.name.toLowerCase().replace(/-/g, "_");
      const hasMirror = docFiles.some((f) => {
        const lower = f.toLowerCase();
        return lower.endsWith("_code.gs.md") && lower.includes(normalized.split("_")[0]!);
      });
      if (!hasMirror) unmirrored.push(proj.name);
    }
    expect(unmirrored).toEqual([]);
  });

  test("7. N+1 Gmail RPC Guard: changed projects/*/Code.js must not add raw thread.getMessages() calls", () => {
    const changed = ratchet.changedFiles();
    const violations: string[] = [];
    for (const proj of listProjectDirs()) {
      if (!changed.has(proj.relCode) || !fs.existsSync(proj.codePath)) continue;
      const lines = fs.readFileSync(proj.codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/\.getMessages\s*\(\s*\)/.test(line) && !line.trim().startsWith("//")) {
          violations.push(`${proj.name}/Code.js:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("8. Batch Append Guard: changed projects/*/Code.js must not use raw getRange(...).setValues() appends", () => {
    const changed = ratchet.changedFiles();
    const violations: string[] = [];
    for (const proj of listProjectDirs()) {
      if (!changed.has(proj.relCode) || !fs.existsSync(proj.codePath)) continue;
      const lines = fs.readFileSync(proj.codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/\.getRange\s*\([^)]*(?:startRow|lastRow|appendRow)[^)]*\)\.setValues\s*\(/.test(line) && !line.trim().startsWith("//")) {
          violations.push(`${proj.name}/Code.js:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("9. Formula-Injection Sanitization Guard: batchAppendRows must sanitize via SheetKit or caller", () => {
    const sheetKit = fs.readFileSync(path.join(coreDir, "src", "SheetKit.js"), "utf8");
    const sheetKitSanitizes = /function batchAppendRows[\s\S]*?row\.map\(sanitizeCellValue\)/.test(sheetKit);
    expect(sheetKitSanitizes).toBe(true);

    const changed = ratchet.changedFiles();
    const violations: string[] = [];
    for (const proj of listProjectDirs()) {
      if (!changed.has(proj.relCode) || !fs.existsSync(proj.codePath)) continue;
      const code = fs.readFileSync(proj.codePath, "utf8");
      const usesNonSheetKitBatchAppend = /(?<!SparkCore\.SheetKit\.)batchAppendRows\s*\(/.test(code);
      if (usesNonSheetKitBatchAppend && !code.includes("sanitizeCellValue")) {
        violations.push(`${proj.name}/Code.js uses non-SheetKit batchAppendRows without sanitizeCellValue`);
      }
    }
    expect(violations).toEqual([]);
  });

  // =========================================================================
  // CONSUMER RATCHETED GUARDS (TOUCH-TO-FIX + NO REGRESSION)
  // =========================================================================

  test("10. Batch Write Ratchet: raw appendRow() calls fail on touched files and never increase", () => {
    const violations: ArchitectureViolation[] = [];
    for (const proj of listProjectDirs()) {
      if (!fs.existsSync(proj.codePath)) continue;
      const lines = fs.readFileSync(proj.codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (/\.appendRow\s*\(/.test(line) && !line.trim().startsWith("//")) {
          violations.push({
            file: proj.relCode,
            line: i + 1,
            message: `Raw appendRow() call (use SparkCore.SheetKit.batchAppendRows): ${line.trim()}`,
          });
        }
      }
    }
    enforceRatchet("no-raw-append-row", violations);
  });

  test("11. Hardcoded Generative Model Literals Ratchet: fail on touched files and never increase", () => {
    const allowlist = new Set(["gemini-decision-1"]);
    const modelRe = /['"](gemini-\d+(?:\.\d+)?-[a-z0-9.-]+)['"]/g;
    const violations: ArchitectureViolation[] = [];
    for (const proj of listProjectDirs()) {
      if (!fs.existsSync(proj.codePath)) continue;
      const lines = fs.readFileSync(proj.codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.trim().startsWith("//")) continue;
        let m: RegExpExecArray | null;
        while ((m = modelRe.exec(line)) !== null) {
          if (!allowlist.has(m[1]!)) {
            violations.push({
              file: proj.relCode,
              line: i + 1,
              message: `Hardcoded generative model literal "${m[1]}" (use SparkCore.DEFAULT_MODEL_LADDER)`,
            });
          }
        }
      }
    }
    enforceRatchet("no-hardcoded-model-literals", violations);
  });

  test("12. Consumer Manifest Hygiene & Library Version Pin Ratchet: canonical SparkCore version and least-privilege scopes", () => {
    const violations: ArchitectureViolation[] = [];
    for (const proj of listProjectDirs()) {
      if (!fs.existsSync(proj.manifestPath)) continue;

      const manifest = JSON.parse(fs.readFileSync(proj.manifestPath, "utf8"));
      const lib = (manifest.dependencies?.libraries || []).find((l: any) => l.userSymbol === "SparkCore");
      if (lib && String(lib.version) !== "1") {
        violations.push({
          file: proj.relManifest,
          message: `SparkCore library version is "${lib.version}" (expected canonical version "1")`,
        });
      }

      const scopes: string[] = manifest.oauthScopes || [];
      if (scopes.includes("https://www.googleapis.com/auth/userinfo.email")) {
        violations.push({
          file: proj.relManifest,
          message: "Overprivileged OAuth scope userinfo.email (prune per IMPLEMENTATION_PLAN §5.2)",
        });
      }
    }

    enforceRatchet("consumer-manifest-hygiene", violations);
  });

  test("13. Consumer Header-Only API Key Ratchet: consumer projects/*/Code.js must not pass API keys via ?key= query strings", () => {
    const violations: ArchitectureViolation[] = [];
    for (const proj of listProjectDirs()) {
      if (!fs.existsSync(proj.codePath)) continue;

      const lines = fs.readFileSync(proj.codePath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.trim().startsWith("//")) continue;
        if (/[?&]key=/.test(line)) {
          violations.push({
            file: proj.relCode,
            line: i + 1,
            message: `API key passed in URL query string (use x-goog-api-key header): ${line.trim()}`,
          });
        }
      }
    }

    enforceRatchet("consumer-no-query-api-key", violations);
  });

  test("14. SheetKit.batchAppendRows Preference: consumer projects check SparkCore.SheetKit.batchAppendRows before SparkCore.batchAppendRows", () => {
    const targets = [
      "projects/writing-style-index/Code.js",
      "projects/receipts-ingestion/Code.js",
    ];
    for (const relPath of targets) {
      const code = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
      const sheetKitIdx = code.indexOf("SparkCore.SheetKit.batchAppendRows");
      const fallbackIdx = code.indexOf("SparkCore.batchAppendRows");
      expect(sheetKitIdx, `${relPath} must reference SparkCore.SheetKit.batchAppendRows`).toBeGreaterThan(-1);
      expect(fallbackIdx, `${relPath} must reference SparkCore.batchAppendRows fallback`).toBeGreaterThan(-1);
      expect(sheetKitIdx, `${relPath} must check SparkCore.SheetKit.batchAppendRows before SparkCore.batchAppendRows`).toBeLessThan(fallbackIdx);
    }
  });

  test("15. Sender-Domain Anchoring Ratchet: receipts-ingestion does not add new unanchored sender substring checks", () => {
    const raw = fs.readFileSync(path.join(repoRoot, "projects", "receipts-ingestion", "Code.js"), "utf8");
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const matches = stripped.match(/\b(?:from|fromLower|sender)(?:\.toLowerCase\(\))?\.(?:includes|indexOf|match)\s*\(/g) || [];
    // Grandfathered baseline is 26 occurrences across 24 lines; lower this cap as legacy vendor checks migrate to hasSenderDomain_.
    expect(matches.length).toBeLessThanOrEqual(26);
  });

  test("16. Receipts SOP Section 5 Vendor Parity Guard: every vendor rule in Code.js is documented in SOP Section 5", () => {
    const code = fs.readFileSync(path.join(repoRoot, "projects", "receipts-ingestion", "Code.js"), "utf8");
    const sop = fs.readFileSync(path.join(repoRoot, "docs", "Financial_Receipts_Label_Refinement_Procedure.md"), "utf8");
    const sec5Header = "## 5. Active Filter Master Registry";
    const sec5Idx = sop.indexOf(sec5Header);
    expect(sec5Idx).toBeGreaterThan(-1);
    const nextHeadingIdx = sop.indexOf("\n## ", sec5Idx + sec5Header.length);
    const sec5 = sop.slice(sec5Idx, nextHeadingIdx >= 0 ? nextHeadingIdx : undefined).toLowerCase();

    const nonDomainSubTokens = new Set(["digital-no-reply", "payments-noreply", "eleven labs"]);
    const discoveredVendors = new Set<string>();
    for (const m of code.matchAll(/\bhasSenderDomain_\(\s*from\s*,\s*['"]([^'"]+)['"]\s*\)/g)) {
      discoveredVendors.add(m[1]!.toLowerCase());
    }
    for (const m of code.matchAll(/\bfrom\.includes\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const token = m[1]!.toLowerCase();
      if (!nonDomainSubTokens.has(token)) discoveredVendors.add(token);
    }
    expect(discoveredVendors.size).toBeGreaterThanOrEqual(20);

    const missing = [...discoveredVendors].filter((v) => {
      const escaped = v.replace(/\./g, "\\.");
      const boundaryRe = new RegExp(`(?:^|[@:.\\s(])${escaped}(?:[\\s)|."]|$)`);
      return !boundaryRe.test(sec5);
    });
    expect(missing).toEqual([]);
  });
});
