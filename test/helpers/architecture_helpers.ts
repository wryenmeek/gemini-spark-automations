import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

export const repoRoot = path.join(import.meta.dir, "..", "..");
export const coreDir = path.join(repoRoot, "core");
export const coreSrcDir = path.join(coreDir, "src");
export const ratchetBaselinePath = path.join(repoRoot, "test", "architecture-ratchet.baseline.json");

export const LEAF_SUBSYSTEMS = ["GeminiFleet", "DriveMetadata", "DriveUtils", "SheetKit", "Harness"] as const;

export interface GasLibraryLoadResult {
  context: Record<string, any>;
  gasProxy: Record<string, any>;
  topLevelFunctions: Set<string>;
  topLevelVars: Set<string>;
  filePushOrder: string[];
  sourceByFile: Record<string, string>;
}

export interface ProjectDirInfo {
  name: string;
  dir: string;
  codePath: string;
  relCode: string;
  manifestPath: string;
  relManifest: string;
}

/**
 * Strips JS block and line comments (including trailing inline `//`) while preserving
 * string literals (`'...'`, `"..."`, `` `...` ``) so URLs like `https://...` remain intact.
 */
export function stripComments(src: string): string {
  return src.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (match, strLiteral) => (strLiteral ? match : ""),
  );
}

export function createBareVmContext(): Record<string, any> {
  const ctx: Record<string, any> = {
    Date, Set, Map, JSON, Math, RegExp, Intl, String, Number, Boolean, Array, Object, Error, ReferenceError,
    parseFloat, parseInt, encodeURIComponent,
  };
  vm.createContext(ctx);
  return ctx;
}

export function listProjectDirs(): ProjectDirInfo[] {
  const projectsRoot = path.join(repoRoot, "projects");
  return fs
    .readdirSync(projectsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = path.join(projectsRoot, entry.name);
      return {
        name: entry.name,
        dir,
        codePath: path.join(dir, "Code.gs"),
        relCode: `projects/${entry.name}/Code.gs`,
        manifestPath: path.join(dir, "appsscript.json"),
        relManifest: `projects/${entry.name}/appsscript.json`,
      };
    });
}

export function collectConsumerScriptFiles(): string[] {
  const results: string[] = [];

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

  const wsaSrc = "/Users/wryen/Documents/Gemini/writing-style-automation/src/Code.js";
  try {
    fs.accessSync(wsaSrc, fs.constants.R_OK);
    results.push(wsaSrc);
  } catch {
    // Sibling repo not present or not readable in this environment
  }

  return results;
}

/**
 * Simulates Google Apps Script's Library Namespace Proxy.
 */
export async function loadSimulatedGasLibrary(mocks: Record<string, any> = {}): Promise<GasLibraryLoadResult> {
  const claspConfig = JSON.parse(await Bun.file(path.join(coreDir, ".clasp.json")).text());
  const filePushOrder: string[] = claspConfig.filePushOrder || [];

  const sourceByFile: Record<string, string> = {};
  const topLevelFunctions = new Set<string>();
  const topLevelVars = new Set<string>();

  for (const file of filePushOrder) {
    const src = await Bun.file(path.join(coreSrcDir, file)).text();
    sourceByFile[file] = src;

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
