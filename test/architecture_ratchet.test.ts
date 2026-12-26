import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  createArchitectureRatchet,
  evaluateRatchet,
  getChangedFiles,
  type RatchetBaseline,
} from "./helpers/architecture_ratchet";

describe("Architecture Test Ratchet Engine", () => {
  test("passes when violating files are untouched and within recorded baseline", () => {
    const baseline: RatchetBaseline = {
      "no-query-api-key": {
        "projects/gtd-state-machine/Code.gs": 1,
      },
    };
    const result = evaluateRatchet({
      ruleId: "no-query-api-key",
      violations: [
        {
          file: "projects/gtd-state-machine/Code.gs",
          line: 387,
          message: "API key passed in URL query string (?key=)",
        },
      ],
      changedFiles: new Set(["README.md"]),
      baseline,
    });

    expect(result.passed).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("fails when a commit or PR modifies a file that still has grandfathered violations", () => {
    const baseline: RatchetBaseline = {
      "no-query-api-key": {
        "projects/gtd-state-machine/Code.gs": 1,
      },
    };
    const result = evaluateRatchet({
      ruleId: "no-query-api-key",
      violations: [
        {
          file: "projects/gtd-state-machine/Code.gs",
          line: 387,
          message: "API key passed in URL query string (?key=)",
        },
      ],
      changedFiles: new Set(["projects/gtd-state-machine/Code.gs"]),
      baseline,
    });

    expect(result.passed).toBe(false);
    expect(result.touchedFileViolations).toHaveLength(1);
    expect(result.errors[0]).toContain("Modified file has violation");
    expect(result.errors[0]).toContain("projects/gtd-state-machine/Code.gs:387");
  });

  test("fails when an untouched file introduces a new violation above its baseline", () => {
    const baseline: RatchetBaseline = {
      "no-empty-catch": {
        "core/src/DriveUtils.js": 2,
      },
    };
    const result = evaluateRatchet({
      ruleId: "no-empty-catch",
      violations: [
        { file: "core/src/DriveUtils.js", line: 10, message: "empty catch" },
        { file: "core/src/DriveUtils.js", line: 20, message: "empty catch" },
        { file: "core/src/DriveUtils.js", line: 30, message: "empty catch" },
      ],
      changedFiles: new Set(),
      baseline,
    });

    expect(result.passed).toBe(false);
    expect(result.regressionViolations).toHaveLength(1);
    expect(result.regressionViolations[0]).toContain("3 violation(s) > baseline 2");
  });

  test("fails when an unbaselined file has any violation, even if not in changedFiles", () => {
    const result = evaluateRatchet({
      ruleId: "no-empty-catch",
      violations: [{ file: "core/src/NewModule.js", line: 5, message: "empty catch" }],
      changedFiles: new Set(),
      baseline: {},
    });

    expect(result.passed).toBe(false);
    expect(result.regressionViolations[0]).toContain("1 violation(s) > baseline 0");
  });

  test("requires tightening the baseline once a file's violations are fixed so they cannot be re-introduced", () => {
    const baseline: RatchetBaseline = {
      "no-query-api-key": {
        "projects/gtd-state-machine/Code.gs": 1,
      },
    };
    const result = evaluateRatchet({
      ruleId: "no-query-api-key",
      violations: [],
      changedFiles: new Set(["projects/gtd-state-machine/Code.gs"]),
      baseline,
    });

    expect(result.passed).toBe(false);
    expect(result.staleBaselineEntries).toHaveLength(1);
    expect(result.staleBaselineEntries[0]).toContain("Ratchet down baseline");
  });

  test("strict mode fails on all violations regardless of baseline or changedFiles", () => {
    const baseline: RatchetBaseline = {
      "no-query-api-key": {
        "projects/gtd-state-machine/Code.gs": 1,
      },
    };
    const result = evaluateRatchet({
      ruleId: "no-query-api-key",
      violations: [{ file: "projects/gtd-state-machine/Code.gs", line: 387, message: "query key" }],
      changedFiles: new Set(),
      baseline,
      strict: true,
    });

    expect(result.passed).toBe(false);
    expect(result.touchedFileViolations).toHaveLength(1);
  });

  test("getChangedFiles honors ARCH_CHANGED_FILES override", () => {
    const files = getChangedFiles(process.cwd(), {
      ARCH_CHANGED_FILES: "core/src/SparkCore.js, projects/drive-tagging/Code.gs\n",
    });
    expect([...files].sort()).toEqual(["core/src/SparkCore.js", "projects/drive-tagging/Code.gs"]);
  });

  test("getChangedFiles uses ARCH_PUSH_BEFORE range on multi-commit CI push to main", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-ratchet-git-"));
    try {
      const git = (args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], { cwd: tmpDir });
        if (res.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
        }
        return res.stdout.toString("utf8").trim();
      };
      git(["init", "-b", "main"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);

      fs.writeFileSync(path.join(tmpDir, "a.txt"), "v1\n");
      git(["add", "a.txt"]);
      git(["commit", "-m", "init"]);
      const beforeSha = git(["rev-parse", "HEAD"]);

      fs.writeFileSync(path.join(tmpDir, "b.txt"), "v1\n");
      git(["add", "b.txt"]);
      git(["commit", "-m", "commit 1"]);

      fs.writeFileSync(path.join(tmpDir, "c.txt"), "v1\n");
      git(["add", "c.txt"]);
      git(["commit", "-m", "commit 2"]);

      const changed = getChangedFiles(tmpDir, {
        CI: "true",
        ARCH_PUSH_BEFORE: beforeSha,
      });
      expect([...changed].sort()).toEqual(["b.txt", "c.txt"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("createArchitectureRatchet writes sorted baselines on ARCH_UPDATE_BASELINE=1 and enforces them on subsequent checks", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-ratchet-"));
    const baselinePath = path.join(tmpDir, "baseline.json");
    try {
      const updater = createArchitectureRatchet({
        repoRoot: tmpDir,
        baselinePath,
        env: { ARCH_UPDATE_BASELINE: "1", ARCH_CHANGED_FILES: "" },
      });
      expect(
        updater.check("rule-b", [
          { file: "b.js", message: "v1" },
          { file: "a.js", message: "v2" },
          { file: "a.js", message: "v3" },
        ]).passed,
      ).toBe(true);
      expect(JSON.parse(fs.readFileSync(baselinePath, "utf8"))).toEqual({
        "rule-b": { "a.js": 2, "b.js": 1 },
      });

      // Untouched check passes against written baseline
      const untouched = createArchitectureRatchet({
        repoRoot: tmpDir,
        baselinePath,
        env: { ARCH_CHANGED_FILES: "README.md" },
      });
      expect(
        untouched.check("rule-b", [
          { file: "b.js", message: "v1" },
          { file: "a.js", message: "v2" },
          { file: "a.js", message: "v3" },
        ]).passed,
      ).toBe(true);

      // Touched check fails when a.js is modified
      const touched = createArchitectureRatchet({
        repoRoot: tmpDir,
        baselinePath,
        env: { ARCH_CHANGED_FILES: "a.js" },
      });
      expect(
        touched.check("rule-b", [
          { file: "b.js", message: "v1" },
          { file: "a.js", message: "v2" },
          { file: "a.js", message: "v3" },
        ]).passed,
      ).toBe(false);

      // Zeroing out removes the rule from baseline
      expect(updater.check("rule-b", []).passed).toBe(true);
      expect(JSON.parse(fs.readFileSync(baselinePath, "utf8"))).toEqual({});
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
