import * as fs from "fs";

export interface ArchitectureViolation {
  /** Repo-relative POSIX path, e.g. "core/src/SparkCore.js" */
  file: string;
  /** Optional 1-based line number */
  line?: number;
  /** Human-readable violation description */
  message: string;
}

/**
 * Per-rule, per-file maximum grandfathered violation counts.
 * Files omitted from a rule's map have an implicit ceiling of 0.
 */
export type RatchetBaseline = Record<string, Record<string, number>>;

export interface RatchetCheckResult {
  passed: boolean;
  /** Violations in files modified by the current commit/PR/working tree (must be 0). */
  touchedFileViolations: ArchitectureViolation[];
  /** Violations in untouched files that exceed their grandfathered baseline (or appear in unbaselined files). */
  regressionViolations: string[];
  /** Touched files whose violations are now lower than their recorded baseline (must ratchet down). */
  staleBaselineEntries: string[];
  /** Combined human-readable failure report (empty when passed === true). */
  errors: string[];
}

export interface EvaluateRatchetOptions {
  ruleId: string;
  violations: ArchitectureViolation[];
  changedFiles: Set<string>;
  baseline: RatchetBaseline;
  /** When true (e.g. ARCH_STRICT=1), treat every file as touched (0 violations allowed repo-wide). */
  strict?: boolean;
}

export interface ArchitectureRatchetOptions {
  repoRoot: string;
  baselinePath: string;
  env?: Record<string, string | undefined>;
}

/**
 * Deep module interface for architectural ratchet enforcement:
 * hides git-diff caching, baseline I/O, ARCH_STRICT, and ARCH_UPDATE_BASELINE
 * behind a two-method seam.
 */
export interface ArchitectureRatchet {
  check(ruleId: string, violations: ArchitectureViolation[]): RatchetCheckResult;
  changedFiles(): Set<string>;
}

function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function runGitLines(args: string[], cwd: string): string[] | null {
  try {
    const proc = Bun.spawnSync(["git", ...args], { cwd });
    if (proc.exitCode !== 0) return null;
    return proc.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .map((s) => normalizePosixPath(s.trim()))
      .filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Collects all repo-relative file paths modified in the current working tree,
 * staged index, PR diff, or latest commit/push on main.
 */
export function getChangedFiles(
  repoRoot: string,
  env: Record<string, string | undefined> = process.env,
): Set<string> {
  if (env.ARCH_CHANGED_FILES !== undefined) {
    const raw = env.ARCH_CHANGED_FILES.trim();
    if (!raw) return new Set();
    return new Set(
      raw
        .split(/[,\r\n]+/)
        .map((s) => normalizePosixPath(s.trim()))
        .filter(Boolean),
    );
  }

  const changed = new Set<string>();
  const addAll = (lines: string[] | null) => {
    if (!lines) return;
    for (const line of lines) changed.add(line);
  };

  // 1. Local working tree & pre-commit staged changes
  addAll(runGitLines(["diff", "--name-only", "--cached"], repoRoot));
  addAll(runGitLines(["diff", "--name-only"], repoRoot));
  addAll(runGitLines(["ls-files", "--others", "--exclude-standard"], repoRoot));

  // 2. Branch / PR diff against base ref
  const baseCandidates: string[] = [];
  if (env.GITHUB_BASE_REF) {
    baseCandidates.push(`origin/${env.GITHUB_BASE_REF}`);
    baseCandidates.push(env.GITHUB_BASE_REF);
  }
  baseCandidates.push("origin/main", "main");

  let branchDiffMatched = false;
  for (const baseRef of baseCandidates) {
    const diffLines = runGitLines(["diff", "--name-only", `${baseRef}...HEAD`], repoRoot);
    if (diffLines !== null) {
      addAll(diffLines);
      branchDiffMatched = true;
      break;
    }
  }

  // 3. Push-to-main fallback: prefer full push range (ARCH_PUSH_BEFORE...HEAD) before HEAD~1...HEAD
  if (env.CI && changed.size === 0 && branchDiffMatched) {
    const pushBefore = (env.ARCH_PUSH_BEFORE || "").trim();
    const isValidBefore = /^[0-9a-f]{7,40}$/i.test(pushBefore) && !/^0+$/.test(pushBefore);
    const pushDiff = isValidBefore
      ? runGitLines(["diff", "--name-only", `${pushBefore}...HEAD`], repoRoot)
      : null;
    if (pushDiff !== null) {
      addAll(pushDiff);
    } else {
      addAll(runGitLines(["diff", "--name-only", "HEAD~1...HEAD"], repoRoot));
    }
  }

  return changed;
}

function loadRatchetBaseline(baselinePath: string): RatchetBaseline {
  if (!fs.existsSync(baselinePath)) return {};
  return JSON.parse(fs.readFileSync(baselinePath, "utf8")) as RatchetBaseline;
}

function writeRatchetBaseline(baselinePath: string, baseline: RatchetBaseline): void {
  const sorted: RatchetBaseline = {};
  for (const ruleId of Object.keys(baseline).sort()) {
    const files = baseline[ruleId] || {};
    const sortedFiles: Record<string, number> = {};
    for (const file of Object.keys(files).sort()) {
      const count = files[file]!;
      if (count > 0) {
        sortedFiles[file] = count;
      }
    }
    if (Object.keys(sortedFiles).length > 0) {
      sorted[ruleId] = sortedFiles;
    }
  }
  fs.writeFileSync(baselinePath, JSON.stringify(sorted, null, 2) + "\n", "utf8");
}

function updateBaselineForRule(
  baselinePath: string,
  ruleId: string,
  violations: ArchitectureViolation[],
): RatchetBaseline {
  const current = loadRatchetBaseline(baselinePath);
  const counts: Record<string, number> = {};
  for (const v of violations) {
    const rel = normalizePosixPath(v.file);
    counts[rel] = (counts[rel] || 0) + 1;
  }
  if (Object.keys(counts).length > 0) {
    current[ruleId] = counts;
  } else {
    delete current[ruleId];
  }
  writeRatchetBaseline(baselinePath, current);
  return current;
}

/**
 * Pure evaluation core for a single ratcheted architectural rule:
 * 1. Any file touched in the current commit/PR/working tree MUST have 0 violations.
 * 2. Any untouched file MUST NOT exceed its recorded baseline count (0 if unlisted).
 * 3. Any file whose violations dropped below its recorded baseline MUST tighten the baseline
 *    so violations can never be re-introduced.
 */
export function evaluateRatchet(options: EvaluateRatchetOptions): RatchetCheckResult {
  const { ruleId, violations, changedFiles, baseline, strict = false } = options;
  const ruleBaseline = baseline[ruleId] || {};

  const normalizedChanged = new Set<string>();
  for (const f of changedFiles) {
    normalizedChanged.add(normalizePosixPath(f));
  }

  const byFile = new Map<string, ArchitectureViolation[]>();
  for (const v of violations) {
    const file = normalizePosixPath(v.file);
    const list = byFile.get(file) || [];
    list.push({ ...v, file });
    byFile.set(file, list);
  }

  const touchedFileViolations: ArchitectureViolation[] = [];
  const regressionViolations: string[] = [];
  const staleBaselineEntries: string[] = [];
  const errors: string[] = [];

  for (const [file, fileViolations] of byFile.entries()) {
    const isTouched = strict || normalizedChanged.has(file);
    const allowed = strict ? 0 : (ruleBaseline[file] ?? 0);

    if (isTouched) {
      touchedFileViolations.push(...fileViolations);
      for (const v of fileViolations) {
        const loc = v.line ? `${v.file}:${v.line}` : v.file;
        errors.push(`[${ruleId}] Modified file has violation (must fix to 0): ${loc} — ${v.message}`);
      }
    } else if (fileViolations.length > allowed) {
      const detail = `[${ruleId}] Regression in ${file}: ${fileViolations.length} violation(s) > baseline ${allowed}`;
      regressionViolations.push(detail);
      errors.push(detail);
      for (const v of fileViolations) {
        const loc = v.line ? `${v.file}:${v.line}` : v.file;
        errors.push(`  - ${loc}: ${v.message}`);
      }
    }
  }

  if (!strict) {
    for (const [file, allowed] of Object.entries(ruleBaseline)) {
      const currentCount = byFile.get(file)?.length ?? 0;
      if (currentCount < allowed) {
        const msg = `[${ruleId}] Ratchet down baseline for ${file}: ${currentCount} < recorded ${allowed}. Update test/architecture-ratchet.baseline.json (or run ARCH_UPDATE_BASELINE=1 bun test test/architecture.test.ts test/consumer_architecture.test.ts) so violations cannot be re-introduced.`;
        staleBaselineEntries.push(msg);
        errors.push(msg);
      }
    }
  }

  return {
    passed: errors.length === 0,
    touchedFileViolations,
    regressionViolations,
    staleBaselineEntries,
    errors,
  };
}

/**
 * Creates a cached architecture ratchet instance bound to a repo and baseline file.
 * Caches git changed-file detection once per instance and encapsulates ARCH_STRICT /
 * ARCH_UPDATE_BASELINE modes so callers only call `ratchet.check(ruleId, violations)`.
 */
export function createArchitectureRatchet(options: ArchitectureRatchetOptions): ArchitectureRatchet {
  const { repoRoot, baselinePath, env = process.env } = options;
  let cachedChanged: Set<string> | null = null;
  let cachedBaseline: RatchetBaseline | null = null;

  const changedFiles = (): Set<string> => {
    if (!cachedChanged) {
      cachedChanged = getChangedFiles(repoRoot, env);
    }
    return new Set(cachedChanged);
  };

  const check = (ruleId: string, violations: ArchitectureViolation[]): RatchetCheckResult => {
    if (env.ARCH_UPDATE_BASELINE === "1") {
      cachedBaseline = updateBaselineForRule(baselinePath, ruleId, violations);
      return {
        passed: true,
        touchedFileViolations: [],
        regressionViolations: [],
        staleBaselineEntries: [],
        errors: [],
      };
    }

    if (!cachedBaseline) {
      cachedBaseline = loadRatchetBaseline(baselinePath);
    }

    return evaluateRatchet({
      ruleId,
      violations,
      changedFiles: changedFiles(),
      baseline: cachedBaseline,
      strict: env.ARCH_STRICT === "1",
    });
  };

  return { check, changedFiles };
}
