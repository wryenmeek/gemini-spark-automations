import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const repoRoot = path.join(import.meta.dir, "..");
const workflowPath = path.join(repoRoot, ".github", "workflows", "deploy-gas.yml");
const ciPath = path.join(repoRoot, ".github", "workflows", "ci.yml");
const scriptPath = path.join(repoRoot, "scripts", "gas_deploy_ci.sh");

type Step = { name?: string; uses?: string; run?: string; if?: string; with?: Record<string, any>; env?: Record<string, string> };
type Job = { name?: string; if?: string; permissions?: Record<string, string>; steps: Step[]; env?: Record<string, string> };
type Workflow = {
  name: string;
  "run-name"?: string;
  on: Record<string, any>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
};

function loadYaml(file: string): any {
  return Bun.YAML.parse(fs.readFileSync(file, "utf8"));
}

function projectDirs(root: string): string[] {
  return fs
    .readdirSync(path.join(root, "projects"), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

// Every job that runs `gas_deploy_ci.sh gates`, with the check names it ignores.
function gateJobs(): { file: string; name: string; ignored: string[] }[] {
  const dir = path.join(repoRoot, ".github", "workflows");
  return fs
    .readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .flatMap((file) =>
      Object.entries((loadYaml(path.join(dir, file)) as Workflow).jobs).flatMap(([key, job]) => {
        const gate = (job.steps ?? []).find((s) => s.run?.includes("gas_deploy_ci.sh gates"));
        if (!gate) return [];
        return [{ file, name: job.name ?? key, ignored: String(gate.env?.GATES_IGNORE_CHECK ?? "").split("\n") }];
      })
    );
}

describe("deploy-gas.yml workflow safety properties", () => {
  const wf = loadYaml(workflowPath) as Workflow;
  const ci = loadYaml(ciPath) as Workflow;
  const job = wf.jobs.deploy!;

  test("runs only after the CI workflow completes on main, or by manual dispatch", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["workflow_dispatch", "workflow_run"]);
    expect(wf.on.workflow_run.workflows).toEqual([ci.name]);
    expect(wf.on.workflow_run.types).toEqual(["completed"]);
    expect(wf.on.workflow_run.branches).toEqual(["main"]);

    const cond = job.if!.replace(/\s+/g, " ");
    expect(cond).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(cond).toContain("github.event.workflow_run.event == 'push'");
    expect(cond).toContain("github.event.workflow_run.head_branch == 'main'");
    expect(cond).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
    expect(cond).toContain("github.ref == 'refs/heads/main'");
  });

  test("checks out and deploys the exact commit CI tested", () => {
    const checkout = job.steps.find((s) => s.uses?.startsWith("actions/checkout@"))!;
    expect(checkout.with!.ref).toContain("github.event.workflow_run.head_sha");
    expect(checkout.with!["fetch-depth"]).toBe(0);
    expect(checkout.with!["persist-credentials"]).toBe(false);
    expect(job.env!.HEAD_SHA).toContain("github.event.workflow_run.head_sha");
    expect(wf["run-name"]).toContain("format('Deploy GAS @ {0}', github.event.workflow_run.head_sha)");
  });

  test("uses least-privilege, read-only permissions", () => {
    expect(wf.permissions).toEqual({});
    expect(job.permissions).toEqual({ contents: "read", actions: "read", checks: "read", statuses: "read" });
  });

  test("gives the GitHub token only to the steps that call the API", () => {
    expect(job.env!.GH_TOKEN).toBeUndefined();
    for (const step of job.steps) {
      const usesApi = (step.run ?? "").includes("gh api") || (step.run ?? "").includes("gas_deploy_ci.sh gates");
      if (usesApi) {
        expect(step.env?.GH_TOKEN).toBe("${{ github.token }}");
      } else {
        expect(step.env?.GH_TOKEN).toBeUndefined();
      }
    }
  });

  test("deploys only after every quality gate on the commit passes, for both triggers", () => {
    const idx = job.steps.findIndex((s) => s.run?.includes("gas_deploy_ci.sh gates"));
    expect(idx).toBeGreaterThan(0);
    const gate = job.steps[idx]!;
    expect(gate.if).toBeUndefined();
    expect(gate.run).toBe('bash scripts/gas_deploy_ci.sh gates "$HEAD_SHA"');
    // The deploy job's own run, the Drive projection job (it waits on the same gates), then the
    // housekeeping jobs that also run on main.
    const projection = loadYaml(path.join(repoRoot, ".github/workflows/project-drive.yml")) as Workflow;
    const ignored = String(gate.env!.GATES_IGNORE_CHECK).split("\n");
    expect(ignored).toEqual([job.name!, projection.jobs.project!.name!, "update", "triage"]);
    const jobKeys = (file: string) => Object.keys((loadYaml(path.join(repoRoot, ".github/workflows", file)) as Workflow).jobs);
    expect(jobKeys("update-pr-branches.yml")).toContain("update");
    expect(jobKeys("issue-triage.yml")).toContain("triage");
    const firstSecretOrPush = job.steps.findIndex((s) => s.env?.CLASPRC_JSON || s.run?.includes("gas_deploy_ci.sh push"));
    const firstBun = job.steps.findIndex((s) => s.uses?.startsWith("oven-sh/setup-bun@"));
    expect(idx).toBeLessThan(firstSecretOrPush);
    expect(idx).toBeLessThan(firstBun);
  });

  test("jobs that wait on the quality gates never wait for each other", () => {
    const jobs = gateJobs();
    expect(jobs.map((j) => j.file)).toEqual(["deploy-gas.yml", "project-drive.yml"]);
    for (const j of jobs) {
      for (const other of jobs) {
        expect(j.ignored, `${j.file} must ignore the check "${other.name}"`).toContain(other.name);
      }
    }
  });

  test("never runs two deploys at once and never cancels a running deploy", () => {
    expect(wf.concurrency.group).toBe("deploy-gas");
    expect(wf.concurrency["cancel-in-progress"]).toBe(false);
  });

  test("run scripts never interpolate ${{ }} expressions (inputs and secrets go through env)", () => {
    for (const step of job.steps) {
      if (step.run) {
        expect(step.run).not.toContain("${{");
      }
    }
    const raw = fs.readFileSync(workflowPath, "utf8");
    const secretRefs = raw.match(/secrets\.[A-Z_]+/g) ?? [];
    expect(secretRefs).toEqual(["secrets.CLASPRC_JSON"]);
    const credStep = job.steps.find((s) => s.env?.CLASPRC_JSON)!;
    expect(credStep.env!.CLASPRC_JSON).toBe("${{ secrets.CLASPRC_JSON }}");
  });

  test("materializes ~/.clasprc.json privately, fails clearly when the secret is empty, and cleans up", () => {
    const credStep = job.steps.find((s) => s.env?.CLASPRC_JSON)!;
    const run = credStep.run!;
    expect(run).toContain('if [ -z "${CLASPRC_JSON:-}" ]');
    expect(run).toContain("CLASPRC_JSON is missing or empty");
    expect(run).toContain("umask 077");
    expect(run).toContain('chmod 600 "$HOME/.clasprc.json"');
    expect(run).not.toMatch(/(echo|cat)[^\n]*\$CLASPRC_JSON"?\s*$/m);
    expect(run).not.toMatch(/cat\s+"?\$HOME\/\.clasprc\.json/);

    const cleanup = job.steps[job.steps.length - 1]!;
    expect(cleanup.if).toBe("always()");
    expect(cleanup.run).toContain('rm -f "$HOME/.clasprc.json"');
  });

  test("dispatch input choices match core plus the real projects/* directories", () => {
    const input = wf.on.workflow_dispatch.inputs.project;
    expect(input.type).toBe("choice");
    expect(input.default).toBe("all");
    expect(input.options).toEqual(["all", "core", ...projectDirs(repoRoot)]);
  });

  test("manual dispatch requires a passing CI run for the same commit", () => {
    const gate = job.steps.find((s) => s.run?.includes("actions/workflows/ci.yml/runs"))!;
    expect(gate.if).toBe("github.event_name == 'workflow_dispatch'");
    expect(gate.run).toContain("head_sha=$HEAD_SHA&status=success");
  });

  test("pins actions to full commit SHAs of the ci.yml versions, Bun like ci.yml, and installs clasp from bun.lock", () => {
    const ciUses = new Set(Object.values(ci.jobs).flatMap((j) => j.steps.map((s) => s.uses).filter(Boolean)));
    const raw = fs.readFileSync(workflowPath, "utf8");
    for (const step of job.steps) {
      if (step.uses) {
        const [action, ref] = step.uses.split("@");
        expect(ref).toMatch(/^[0-9a-f]{40}$/);
        const major = raw.match(new RegExp(`uses: ${action}@${ref} # (v\\d+)\\.`))?.[1];
        expect(major).toBeDefined();
        expect(ciUses.has(`${action}@${major}`)).toBe(true);
      }
    }
    const ciBun = Object.values(ci.jobs)
      .flatMap((j) => j.steps)
      .find((s) => s.uses?.startsWith("oven-sh/setup-bun@"))!;
    const bun = job.steps.find((s) => s.uses?.startsWith("oven-sh/setup-bun@"))!;
    expect(bun.with!["bun-version"]).toBe(ciBun.with!["bun-version"]);

    const allRuns = job.steps.map((s) => s.run ?? "").join("\n");
    expect(allRuns).toContain("bun install --frozen-lockfile");
    expect(allRuns).not.toMatch(/npm (i|install) -g|bun (add|install) -g|npx /);
  });
});

describe("workflow supply-chain safety properties", () => {
  test("no workflow invokes an unpinned remote installer script from raw.githubusercontent.com/.../main/", () => {
    const workflowsDir = path.join(repoRoot, ".github", "workflows");
    const files = fs.readdirSync(workflowsDir).filter((f) => f.endsWith(".yml")).sort();
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(path.join(workflowsDir, file), "utf8");
      expect(content).not.toMatch(/raw\.githubusercontent\.com\/[^\s'"]+\/main\//);
    }
  });

  test("ci.yml verifies actionlint download with sha256sum", () => {
    const ci = loadYaml(ciPath) as Workflow;
    const actionlintStep = Object.values(ci.jobs)
      .flatMap((j) => j.steps)
      .find((s) => s.run?.includes("actionlint"));
    expect(actionlintStep).toBeDefined();
    expect(actionlintStep!.run).toContain("sha256sum -c -");
  });
});

describe("scripts/gas_deploy_ci.sh", () => {
  let tmp: string;
  let repo: string;
  let summary: string;
  let pushLog: string;
  let fakeClasp: string;

  function sh(cmd: string[], cwd = repo, env: Record<string, string> = {}) {
    const res = Bun.spawnSync(cmd, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
  }

  function git(...args: string[]): string {
    const r = sh(["git", ...args]);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
    return r.out.trim();
  }

  function write(rel: string, content: string) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  function commit(msg: string): string {
    git("add", "-A");
    git("commit", "-q", "-m", msg);
    return git("rev-parse", "HEAD");
  }

  function targets(base: string, head: string, selection?: string) {
    const args = ["bash", scriptPath, "targets", base, head];
    if (selection !== undefined) args.push(selection);
    const r = sh(args, repo, { GAS_DEPLOY_ROOT: repo });
    return { ...r, list: r.out.split("\n").filter(Boolean) };
  }

  function push(targetList: string[], env: Record<string, string> = {}) {
    fs.writeFileSync(summary, "");
    fs.writeFileSync(pushLog, "");
    const r = sh(["bash", scriptPath, "push", ...targetList], repo, {
      GAS_DEPLOY_ROOT: repo,
      CLASP: fakeClasp,
      GITHUB_STEP_SUMMARY: summary,
      PUSH_LOG: pushLog,
      ...env,
    });
    return {
      ...r,
      summary: fs.readFileSync(summary, "utf8"),
      pushed: fs.readFileSync(pushLog, "utf8").split("\n").filter(Boolean),
    };
  }

  const clasp = (id: string) => JSON.stringify({ scriptId: id, rootDir: "" });

  let c0: string, c1: string, c2: string, c3: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gas-deploy-"));
    repo = path.join(tmp, "repo");
    summary = path.join(tmp, "summary.md");
    pushLog = path.join(tmp, "push.log");
    fakeClasp = path.join(tmp, "fake-clasp.sh");
    fs.writeFileSync(
      fakeClasp,
      [
        "#!/usr/bin/env bash",
        'echo "$(basename "$PWD") $*" >> "$PUSH_LOG"',
        'if [ -n "${FAIL_IN:-}" ] && [ "$(basename "$PWD")" = "$FAIL_IN" ]; then exit 1; fi',
        "exit 0",
      ].join("\n") + "\n",
      { mode: 0o755 }
    );
    fs.mkdirSync(repo);
    git("init", "-q", "-b", "main");
    write("README.md", "x\n");
    write("core/.clasp.json", clasp("core-id"));
    write("core/src/A.js", "var a = 1;\n");
    write("projects/alpha/.clasp.json", clasp("alpha-id"));
    write("projects/alpha/Code.js", "1\n");
    write("projects/beta/.clasp.json", clasp("beta-id"));
    write("projects/beta/Code.js", "1\n");
    c0 = commit("init");
    write("projects/beta/Code.js", "2\n");
    write("README.md", "y\n");
    c1 = commit("beta + docs");
    write("core/src/A.js", "var a = 2;\n");
    write("projects/alpha/Code.js", "2\n");
    c2 = commit("core + alpha");
    write("docs/x.md", "docs only\n");
    c3 = commit("docs only");
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("lists core first, then changed projects, from the previous deployed commit", () => {
    expect(targets(c0, c2).list).toEqual(["core", "alpha", "beta"]);
    expect(targets(c1, c2).list).toEqual(["core", "alpha"]);
    expect(targets(c0, c1).list).toEqual(["beta"]);
  });

  test("docs-only changes deploy nothing", () => {
    const r = targets(c2, c3);
    expect(r.code).toBe(0);
    expect(r.list).toEqual([]);
  });

  test("falls back to the first parent when there is no usable previous deployed commit", () => {
    expect(targets("", c2).list).toEqual(["core", "alpha"]);
    const unknown = targets("0123456789abcdef0123456789abcdef01234567", c2);
    expect(unknown.list).toEqual(["core", "alpha"]);
    expect(unknown.err).toContain("not an ancestor");
  });

  test("never redeploys an older commit over a newer deployed one", () => {
    const r = targets(c3, c1);
    expect(r.code).toBe(0);
    expect(r.list).toEqual([]);
    expect(r.err).toContain("nothing to deploy");
  });

  test("manual selections are validated against projects/* and reject injection", () => {
    expect(targets("", c3, "all").list).toEqual(["core", "alpha", "beta"]);
    expect(targets("", c3, "core").list).toEqual(["core"]);
    expect(targets("", c3, "beta").list).toEqual(["beta"]);
    for (const bad of ["gamma", "../core", "alpha;touch pwned", "$(id)", "Alpha", "-rf"]) {
      const r = targets("", c3, bad);
      expect(r.code).not.toBe(0);
      expect(r.list).toEqual([]);
    }
    expect(fs.existsSync(path.join(repo, "pwned"))).toBe(false);
  });

  test("pushes in the given order with --force and writes a status table", () => {
    const r = push(["core", "alpha", "beta"], { DEPLOY_MODE: "workflow_run", DEPLOY_BASE: c1, DEPLOY_HEAD: c2 });
    expect(r.code).toBe(0);
    expect(r.pushed).toEqual(["core push --force", "alpha push --force", "beta push --force"]);
    expect(r.summary).toContain("| Target | Directory | Result | Detail |");
    expect(r.summary).toContain("| SparkCore (library) | `core` | ✅ pushed |");
    expect(r.summary).toContain("| alpha | `projects/alpha` | ✅ pushed |");
    expect(r.summary).toContain(`Head: \`${c2}\``);
  });

  test("a failed SparkCore push stops consumer pushes and fails the job", () => {
    const r = push(["core", "alpha"], { FAIL_IN: "core" });
    expect(r.code).not.toBe(0);
    expect(r.pushed).toEqual(["core push --force"]);
    expect(r.summary).toContain("| SparkCore (library) | `core` | ❌ failed |");
    expect(r.summary).toContain("| alpha | `projects/alpha` | ⏭️ skipped | SparkCore push failed");
  });

  test("a failed project push does not block the others but fails the job", () => {
    const r = push(["alpha", "beta"], { FAIL_IN: "alpha" });
    expect(r.code).not.toBe(0);
    expect(r.pushed).toEqual(["alpha push --force", "beta push --force"]);
    expect(r.summary).toContain("| beta | `projects/beta` | ✅ pushed |");
  });

  test("a project without a scriptId is reported as failed and never pushed", () => {
    write("projects/beta/.clasp.json", JSON.stringify({ scriptId: "", rootDir: "" }));
    try {
      const r = push(["beta"]);
      expect(r.code).not.toBe(0);
      expect(r.pushed).toEqual([]);
      expect(r.summary).toContain("no scriptId in .clasp.json");
    } finally {
      write("projects/beta/.clasp.json", clasp("beta-id"));
    }
  });

  describe("gates", () => {
    const sha = "a".repeat(40);
    const own = "clasp push (core first, then changed projects)";
    let fakeGh: string;

    const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion });
    const ciPass = [
      run("Security & Hygiene Gates", "completed", "success"),
      run("Apps Script & SparkCore Suite", "completed", "success"),
      run("Python Lint & Wheel Depot Bridge", "completed", "success"),
    ];

    // Each call to the fake gh reads the next fixture for that endpoint (the last one repeats).
    function gates(checkPages: object[][], statuses: object[] = [], env: Record<string, string> = {}, arg = sha) {
      const dir = fs.mkdtempSync(path.join(tmp, "gates-"));
      const checkFiles = checkPages.map((runs, i) => {
        const f = path.join(dir, `checks-${i}.json`);
        fs.writeFileSync(f, JSON.stringify({ total_count: runs.length, check_runs: runs }));
        return f;
      });
      const statusFile = path.join(dir, "status.json");
      fs.writeFileSync(statusFile, JSON.stringify({ state: "success", total_count: statuses.length, statuses }));
      return sh(["bash", scriptPath, "gates", arg], repo, {
        GAS_DEPLOY_ROOT: repo,
        GH: fakeGh,
        REPO: "owner/repo",
        GATES_IGNORE_CHECK: own,
        GATES_INTERVAL: "0",
        FAKE_CHECKS: checkFiles.join(":"),
        FAKE_STATUS: statusFile,
        FAKE_STATE: path.join(dir, "calls"),
        ...env,
      });
    }

    beforeAll(() => {
      fakeGh = path.join(tmp, "fake-gh.sh");
      fs.writeFileSync(
        fakeGh,
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          '[ -z "${FAKE_GH_FAIL:-}" ] || exit 1',
          'url="$2"; filter=""',
          'while [ "$#" -gt 0 ]; do if [ "$1" = --jq ]; then filter="$2"; fi; shift; done',
          'echo "$url" >> "$FAKE_STATE.urls"',
          'case "$url" in',
          '  */check-runs*)',
          '    n=$(cat "$FAKE_STATE" 2>/dev/null || echo 0); echo $((n + 1)) > "$FAKE_STATE"',
          '    IFS=: read -ra files <<<"$FAKE_CHECKS"',
          '    i=$(( n < ${#files[@]} ? n : ${#files[@]} - 1 ))',
          '    jq -r "$filter" "${files[$i]}" ;;',
          '  */status*) jq -r "$filter" "$FAKE_STATUS" ;;',
          "  *) exit 1 ;;",
          "esac",
        ].join("\n") + "\n",
        { mode: 0o755 }
      );
    });

    test("passes when every check run and status passed, ignoring the deploy job's own run", () => {
      const r = gates([[...ciPass, run("CodeQL", "completed", "neutral"), run("optional", "completed", "skipped"), run(own, "in_progress", null)]], [
        { context: "ci/external", state: "success" },
      ]);
      expect(r.code).toBe(0);
      expect(r.err).toContain("All 6 quality gate(s)");
    });

    test("ignores every listed housekeeping check, but no other check with a different name", () => {
      const list = { GATES_IGNORE_CHECK: [own, "update", "triage"].join("\n") };
      const housekeeping = gates([[...ciPass, run("update", "completed", "cancelled"), run("triage", "completed", "failure")]], [], list);
      expect(housekeeping.code).toBe(0);
      const other = gates([[...ciPass, run("update tests", "completed", "failure")]], [], list);
      expect(other.code).toBe(1);
      expect(other.err).toContain("update tests");
    });

    test("each workflow's ignore list passes while every other gate job on the commit still runs", () => {
      const jobs = gateJobs();
      const running = jobs.map((j) => run(j.name, "in_progress", null));
      for (const j of jobs) {
        const r = gates([[...ciPass, ...running]], [], { GATES_IGNORE_CHECK: j.ignored.join("\n"), GATES_TIMEOUT: "0" });
        expect(r.err).toContain(`All ${ciPass.length} quality gate(s)`);
        expect(r.code).toBe(0);
      }
    });

    test("asks for the latest attempt of each check on the exact commit", () => {
      const dir = fs.mkdtempSync(path.join(tmp, "urls-"));
      gates([ciPass], [], { FAKE_STATE: path.join(dir, "calls") });
      const urls = fs.readFileSync(path.join(dir, "calls.urls"), "utf8");
      expect(urls).toContain(`repos/owner/repo/commits/${sha}/check-runs?filter=latest`);
      expect(urls).toContain(`repos/owner/repo/commits/${sha}/status`);
    });

    for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure"]) {
      test(`refuses to deploy when a check ended as ${conclusion}`, () => {
        const r = gates([[...ciPass, run("Some gate", "completed", conclusion)]]);
        expect(r.code).toBe(1);
        expect(r.err).toContain("did not pass");
        expect(r.err).toContain("check: Some gate");
      });
    }

    test("refuses to deploy when a commit status failed or errored", () => {
      for (const state of ["failure", "error"]) {
        const r = gates([ciPass], [{ context: "ext/gate", state }]);
        expect(r.code).toBe(1);
        expect(r.err).toContain("status: ext/gate");
      }
    });

    test("waits for running checks, then deploys once they pass", () => {
      const r = gates([[...ciPass, run("Slow gate", "in_progress", null)], [...ciPass, run("Slow gate", "completed", "success")]]);
      expect(r.code).toBe(0);
      expect(r.err).toContain("Waiting for 1 quality gate(s)");
    });

    test("waits for running checks, then refuses if one fails", () => {
      const r = gates([[...ciPass, run("Slow gate", "queued", null)], [...ciPass, run("Slow gate", "completed", "failure")]]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("check: Slow gate");
    });

    test("gives up when checks are still running at the timeout", () => {
      const r = gates([[...ciPass, run("Stuck gate", "in_progress", null)]], [{ context: "ext/slow", state: "pending" }], { GATES_TIMEOUT: "0" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("still running");
      expect(r.err).toContain("check: Stuck gate");
      expect(r.err).toContain("status: ext/slow");
    });

    test("refuses when no checks were reported or the API cannot be read", () => {
      expect(gates([[run(own, "in_progress", null)]]).code).toBe(1);
      const r = gates([ciPass], [], { FAKE_GH_FAIL: "1" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("Could not read the checks");
    });

    test("rejects anything but a full commit SHA", () => {
      for (const bad of ["", "abc123", "A".repeat(40), `${sha};id`]) {
        expect(gates([ciPass], [], {}, bad).code).toBe(2);
      }
    });
  });

  test("an empty target list writes a nothing-to-deploy summary", () => {
    const r = push([]);
    expect(r.code).toBe(0);
    expect(r.pushed).toEqual([]);
    expect(r.summary).toContain("nothing was pushed");
  });
});
