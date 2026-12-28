import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

const REPO_ROOT = join(import.meta.dir, "..");
const MANIFEST_PATH = join(REPO_ROOT, "pipeline_manifest.json");
const WORKFLOW_PATH = join(REPO_ROOT, ".github", "workflows", "project-drive.yml");

describe("pipeline_manifest.json integrity", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf-8"));

  test("declares required top-level sections and human-owned Status column", () => {
    expect(manifest.manifest_version).toBe(1);
    expect(manifest.control_plane.registry_tab).toBe("Pipeline_Registry");
    expect(manifest.control_plane.human_owned_columns).toContain("Status");
    expect(Array.isArray(manifest.pipelines)).toBe(true);
    expect(manifest.pipelines.length).toBe(5);
    expect(Array.isArray(manifest.drive_docs)).toBe(true);
    expect(manifest.drive_docs.length).toBeGreaterThanOrEqual(7);
  });

  test("every pipeline matches its .clasp.json scriptId, code file, and trigger setup function", () => {
    for (const p of manifest.pipelines) {
      const claspPath = join(REPO_ROOT, p.project_dir, ".clasp.json");
      expect(existsSync(claspPath)).toBe(true);
      const clasp = JSON.parse(readFileSync(claspPath, "utf-8"));
      expect(p.script_id).toBe(clasp.scriptId);
      expect(p.script_url).toBe(`https://script.google.com/d/${clasp.scriptId}/edit`);

      const codePath = join(REPO_ROOT, p.code_path);
      expect(existsSync(codePath)).toBe(true);
      const code = readFileSync(codePath, "utf-8");
      expect(code).toContain(`function ${p.trigger_setup_fn}`);

      expect(existsSync(join(REPO_ROOT, p.sop_doc))).toBe(true);
      expect(Array.isArray(p.modalities)).toBe(true);
      expect(p.modalities.length).toBeGreaterThan(0);
    }
  });

  test("every drive_docs entry references an existing source file and valid mode", () => {
    const pipelineIds = new Set(manifest.pipelines.map((p: any) => p.id));
    for (const doc of manifest.drive_docs) {
      expect(["full", "summary_pointer"]).toContain(doc.mode);
      expect(existsSync(join(REPO_ROOT, doc.source_doc))).toBe(true);
      if (doc.mode === "summary_pointer") {
        expect(pipelineIds.has(doc.pipeline_id)).toBe(true);
      }
      expect(doc.metadata && typeof doc.metadata.doc_type).toBe("string");
      expect(Array.isArray(doc.metadata.tags)).toBe(true);
    }
  });
});

describe("project-drive.yml workflow safety invariants", () => {
  const workflow = readFileSync(WORKFLOW_PATH, "utf-8");

  test("enforces post-CI main-only trigger, concurrency, least-privilege permissions, and secret cleanup", () => {
    expect(workflow).toContain("workflow_run:");
    expect(workflow).toContain('workflows: ["CI Pipeline"]');
    expect(workflow).toContain("branches: [main]");
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("dry_run:");
    expect(workflow).toContain("permissions: {}");
    expect(workflow).toContain("group: project-drive");
    expect(workflow).toContain("cancel-in-progress: false");
    expect(workflow).toContain("scripts/gas_deploy_ci.sh gates");
    expect(workflow).toContain("DRIVE_SYNC_CREDENTIALS_JSON");
    expect(workflow).toContain("if: always()");
    expect(workflow).toContain('rm -f "$RUNNER_TEMP/drive-sync-creds.json"');
  });
});
