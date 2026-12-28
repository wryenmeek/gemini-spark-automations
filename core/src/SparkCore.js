/**
 * SparkCore.js — Reusable Google Apps Script Core Library for Gemini Spark Automations
 *
 * Consolidates shared infrastructure across all pipelines:
 * - GeminiFleet: Dynamic model discovery, Flash-first ladder, 429 daily quota tracking & failover
 * - DriveMetadata: Direct-to-storage Schema v1 JSONL file descriptions (zero-token screening)
 * - DriveUtils: Safe doc creation, BFS recursive crawler, 25+ char ID extraction
 * - SheetKit: Queue deduplication, float year & Excel date normalizers, chunked appends
 * - Harness: 4-minute execution timer budget supervisor, error dispatching & chunked PropertiesService state persistence (`writeChunkedState`, `readChunkedState`, `clearChunkedState`)
 *
 * Google Apps Script Library Contract:
 * GAS exposes top-level `function` declarations (not ending with `_`) and top-level `var`
 * bindings directly on the consumer's library identifier (`SparkCore.<member>`).
 * Every facade method and constant below MUST have a matching top-level export.
 */

var GeminiFleet_ = typeof GeminiFleet !== "undefined" ? GeminiFleet : null;
var DriveMetadata_ = typeof DriveMetadata !== "undefined" ? DriveMetadata : null;
var DriveUtils_ = typeof DriveUtils !== "undefined" ? DriveUtils : null;
var SheetKit_ = typeof SheetKit !== "undefined" ? SheetKit : null;
var Harness_ = typeof Harness !== "undefined" ? Harness : null;

function resolveSubsystem_(current, globalName, reqPath) {
  if (current) return current;
  if (typeof globalThis !== "undefined" && globalThis[globalName]) return globalThis[globalName];
  if (typeof global !== "undefined" && global[globalName]) return global[globalName];
  if (typeof require !== "undefined") {
    try {
      return require(reqPath);
    } catch (_) {
      return null;
    }
  }
  return null;
}

function getFleet_() {
  GeminiFleet_ = resolveSubsystem_(GeminiFleet_, "GeminiFleet", "./GeminiFleet.js");
  return GeminiFleet_;
}
function getDriveMetadata_() {
  DriveMetadata_ = resolveSubsystem_(DriveMetadata_, "DriveMetadata", "./DriveMetadata.js");
  return DriveMetadata_;
}
function getDriveUtils_() {
  DriveUtils_ = resolveSubsystem_(DriveUtils_, "DriveUtils", "./DriveUtils.js");
  return DriveUtils_;
}
function getSheetKit_() {
  SheetKit_ = resolveSubsystem_(SheetKit_, "SheetKit", "./SheetKit.js");
  return SheetKit_;
}
function getHarness_() {
  Harness_ = resolveSubsystem_(Harness_, "Harness", "./Harness.js");
  return Harness_;
}

// =========================================================================
// TOP-LEVEL GAS LIBRARY EXPORTS
// Exposed directly as SparkCore.<fn>(...) and SparkCore.DEFAULT_MODEL_LADDER
// =========================================================================

var version = "1.0.0";
var DEFAULT_MODEL_LADDER = Object.freeze((function() {
  var fleet = getFleet_();
  return fleet && fleet.DEFAULT_MODEL_LADDER ? fleet.DEFAULT_MODEL_LADDER.slice() : [];
})());

// --- GeminiFleet ---
function callGeminiAPI(payload, apiKey, modelOrLadder, options) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.callGeminiAPI(payload, apiKey, modelOrLadder, options);
}
function discoverAvailableModels(apiKey, options) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.discoverAvailableModels(apiKey, options);
}
function getDynamicModelLadder(apiKey, configLadder) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.getDynamicModelLadder(apiKey, configLadder);
}
function isDailyQuotaError(statusCode, responseText) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.isDailyQuotaError(statusCode, responseText);
}
function isModelDailyExhausted(model) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.isModelDailyExhausted(model);
}
function markModelDailyExhausted(model) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.markModelDailyExhausted(model);
}
function clearModelBans() {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.clearModelBans();
}
function getSecondsUntilPacificMidnight() {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.getSecondsUntilPacificMidnight();
}
function getSecondsUntilUtcMidnight() {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.getSecondsUntilUtcMidnight();
}
function isDiscoverableModelName(modelName) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.isDiscoverableModelName(modelName);
}
/**
 * Calls the Gemini Decisions API (`/v1beta/decisions`) via GeminiFleet.
 * Supports `options.model` (primary model override) and `options.fallbackModel`
 * (secondary model on daily quota ban, daily quota error, HTTP 404, or HTTP 429).
 */
function callDecisionsAPI(input, questions, apiKey, options) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.callDecisionsAPI(input, questions, apiKey, options);
}
function getChoiceDecision(results, questionId) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.getChoiceDecision(results, questionId);
}
function createTokenBudget(maxTokens) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.createTokenBudget(maxTokens);
}
function getSessionTokenUsage() {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.getSessionTokenUsage();
}
function resetSessionTokenBudget(maxTokens) {
  var fleet = getFleet_();
  if (!fleet) throw new ReferenceError("GeminiFleet subsystem is unavailable");
  return fleet.resetSessionTokenBudget(maxTokens);
}

// --- DriveMetadata ---
function parseMetadata(description) {
  var dm = getDriveMetadata_();
  if (!dm) throw new ReferenceError("DriveMetadata subsystem is unavailable");
  return dm.parseMetadata(description);
}
function formatMetadata(data) {
  var dm = getDriveMetadata_();
  if (!dm) throw new ReferenceError("DriveMetadata subsystem is unavailable");
  return dm.formatMetadata(data);
}
function isAlreadyClassified(fileOrDescription) {
  var dm = getDriveMetadata_();
  if (!dm) throw new ReferenceError("DriveMetadata subsystem is unavailable");
  return dm.isAlreadyClassified(fileOrDescription);
}
function updateFileMetadata(fileOrId, metadata, extraTags) {
  var dm = getDriveMetadata_();
  if (!dm) throw new ReferenceError("DriveMetadata subsystem is unavailable");
  return dm.updateFileMetadata(fileOrId, metadata, extraTags);
}
function tagAsAiGenerated(fileOrId, generatorName, extraTags) {
  var dm = getDriveMetadata_();
  if (!dm) throw new ReferenceError("DriveMetadata subsystem is unavailable");
  return dm.tagAsAiGenerated(fileOrId, generatorName, extraTags);
}
function isAiTaggedInDescription(fileOrDescription) {
  var dm = getDriveMetadata_();
  if (!dm) throw new ReferenceError("DriveMetadata subsystem is unavailable");
  return dm.isAiTaggedInDescription(fileOrDescription);
}

// --- DriveUtils ---
function createDocInFolder(name, content, targetFolder) {
  var du = getDriveUtils_();
  if (!du) throw new ReferenceError("DriveUtils subsystem is unavailable");
  return du.createDocInFolder(name, content, targetFolder);
}
function extractFileId(urlOrId) {
  var du = getDriveUtils_();
  if (!du) throw new ReferenceError("DriveUtils subsystem is unavailable");
  return du.extractFileId(urlOrId);
}
function crawlFolderTree(rootFolder, options) {
  var du = getDriveUtils_();
  if (!du) throw new ReferenceError("DriveUtils subsystem is unavailable");
  return du.crawlFolderTree(rootFolder, options);
}
function extractFileTextSnippet(file, wordLimit) {
  var du = getDriveUtils_();
  if (!du) throw new ReferenceError("DriveUtils subsystem is unavailable");
  return du.extractFileTextSnippet(file, wordLimit);
}
function getPrimaryParentId(file) {
  var du = getDriveUtils_();
  if (!du) throw new ReferenceError("DriveUtils subsystem is unavailable");
  return du.getPrimaryParentId(file);
}
function isFolderExcluded(file, excludedFolderIds) {
  var du = getDriveUtils_();
  if (!du) throw new ReferenceError("DriveUtils subsystem is unavailable");
  return du.isFolderExcluded(file, excludedFolderIds);
}
function isTitleExcluded(title, keywords) {
  var du = getDriveUtils_();
  if (!du) throw new ReferenceError("DriveUtils subsystem is unavailable");
  return du.isTitleExcluded(title, keywords);
}

// --- SheetKit ---
function sanitizeCellValue(val) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.sanitizeCellValue(val);
}
function getQueuedFileIds(sheet, colIndex) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.getQueuedFileIds(sheet, colIndex);
}
function getIndexedFileIds(ss, sheetMap) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.getIndexedFileIds(ss, sheetMap);
}
function normalizeYearOrDateCell(val, fullDate) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.normalizeYearOrDateCell(val, fullDate);
}
function normalizeYear(val) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.normalizeYear(val);
}
function normalizeDate(val) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.normalizeDate(val);
}
function applyApprovedTaxonomyMerges(tags, mergeMap) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.applyApprovedTaxonomyMerges(tags, mergeMap);
}
function batchAppendRows(sheet, rows, chunkSize, options) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.batchAppendRows(sheet, rows, chunkSize, options);
}
function appendRowsWithRetry(spreadsheetId, tabName, rows, options) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.appendRowsWithRetry(spreadsheetId, tabName, rows, options);
}
function deduplicateRowsByColumn(sheet, colIndex, options) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.deduplicateRowsByColumn(sheet, colIndex, options);
}
function normalizeDateColumn(sheet, colIndex, options) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.normalizeDateColumn(sheet, colIndex, options);
}
function backfillEmptyCells(sheet, targetColIndex, options) {
  var sk = getSheetKit_();
  if (!sk) throw new ReferenceError("SheetKit subsystem is unavailable");
  return sk.backfillEmptyCells(sheet, targetColIndex, options);
}

// --- Harness ---
function createExecutionBudget(maxRunTimeMs) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.createExecutionBudget(maxRunTimeMs);
}
function writeChunkedState(key, value, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.writeChunkedState(key, value, options);
}
function readChunkedState(key, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.readChunkedState(key, options);
}
function clearChunkedState(key, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.clearChunkedState(key, options);
}
function dispatchError(contextName, error, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.dispatchError(contextName, error, options);
}
function safeExecute(contextName, fn, fallbackValue, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.safeExecute(contextName, fn, fallbackValue, options);
}
function withScriptLock(fn, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.withScriptLock(fn, options);
}
function clearTriggers(handlerNames) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.clearTriggers(handlerNames);
}
function installDailyTrigger(handlerName, hour, minute) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.installDailyTrigger(handlerName, hour, minute);
}
function installIntervalTrigger(handlerName, intervalMinutes) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.installIntervalTrigger(handlerName, intervalMinutes);
}
function installWeeklyTrigger(handlerName, dayOfWeek, hour) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.installWeeklyTrigger(handlerName, dayOfWeek, hour);
}
function createTaskAlert(title, notes, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.createTaskAlert(title, notes, options);
}
function upsertAlertTask(alertKey, title, notes, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.upsertAlertTask(alertKey, title, notes, options);
}
function sendEmailDigest(options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.sendEmailDigest(options);
}
function isPipelinePaused(pipelineId, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  return harness.isPipelinePaused(pipelineId, options);
}
function logRunTelemetry(entry, options) {
  var harness = getHarness_();
  if (!harness) throw new ReferenceError("Harness subsystem is unavailable");
  var opts = options ? Object.assign({}, options) : {};
  if (!opts.sheetKit) {
    var sk = getSheetKit_();
    if (sk) opts.sheetKit = sk;
  }
  return harness.logRunTelemetry(entry, opts);
}

// =========================================================================
// UNIFIED FACADE OBJECT (Node / Bun / CommonJS / Legacy GAS Compatibility)
// =========================================================================

var SparkCore = (function() {
  var core = {
    version: version,

    // Modular Subsystems
    GeminiFleet: null,
    DriveMetadata: null,
    DriveUtils: null,
    SheetKit: null,
    Harness: null,

    // Direct Convenience Facades: Gemini
    callGeminiAPI: callGeminiAPI,
    discoverAvailableModels: discoverAvailableModels,
    getDynamicModelLadder: getDynamicModelLadder,
    isDailyQuotaError: isDailyQuotaError,
    isModelDailyExhausted: isModelDailyExhausted,
    markModelDailyExhausted: markModelDailyExhausted,
    clearModelBans: clearModelBans,
    getSecondsUntilPacificMidnight: getSecondsUntilPacificMidnight,
    getSecondsUntilUtcMidnight: getSecondsUntilUtcMidnight,
    isDiscoverableModelName: isDiscoverableModelName,
    callDecisionsAPI: callDecisionsAPI,
    getChoiceDecision: getChoiceDecision,
    createTokenBudget: createTokenBudget,
    getSessionTokenUsage: getSessionTokenUsage,
    resetSessionTokenBudget: resetSessionTokenBudget,

    // Direct Convenience Facades: Drive Metadata
    parseMetadata: parseMetadata,
    formatMetadata: formatMetadata,
    isAlreadyClassified: isAlreadyClassified,
    updateFileMetadata: updateFileMetadata,
    tagAsAiGenerated: tagAsAiGenerated,
    isAiTaggedInDescription: isAiTaggedInDescription,

    // Direct Convenience Facades: Drive Utils
    createDocInFolder: createDocInFolder,
    extractFileId: extractFileId,
    crawlFolderTree: crawlFolderTree,
    extractFileTextSnippet: extractFileTextSnippet,
    getPrimaryParentId: getPrimaryParentId,
    isFolderExcluded: isFolderExcluded,
    isTitleExcluded: isTitleExcluded,

    // Direct Convenience Facades: Sheet Kit
    sanitizeCellValue: sanitizeCellValue,
    getQueuedFileIds: getQueuedFileIds,
    getIndexedFileIds: getIndexedFileIds,
    normalizeYearOrDateCell: normalizeYearOrDateCell,
    normalizeYear: normalizeYear,
    normalizeDate: normalizeDate,
    applyApprovedTaxonomyMerges: applyApprovedTaxonomyMerges,
    batchAppendRows: batchAppendRows,
    appendRowsWithRetry: appendRowsWithRetry,
    deduplicateRowsByColumn: deduplicateRowsByColumn,
    normalizeDateColumn: normalizeDateColumn,
    backfillEmptyCells: backfillEmptyCells,

    // Direct Convenience Facades: Harness
    createExecutionBudget: createExecutionBudget,
    writeChunkedState: writeChunkedState,
    readChunkedState: readChunkedState,
    clearChunkedState: clearChunkedState,
    dispatchError: dispatchError,
    safeExecute: safeExecute,
    withScriptLock: withScriptLock,
    clearTriggers: clearTriggers,
    installDailyTrigger: installDailyTrigger,
    installIntervalTrigger: installIntervalTrigger,
    installWeeklyTrigger: installWeeklyTrigger,
    createTaskAlert: createTaskAlert,
    upsertAlertTask: upsertAlertTask,
    sendEmailDigest: sendEmailDigest,
    isPipelinePaused: isPipelinePaused,
    logRunTelemetry: logRunTelemetry
  };

  // Modular Subsystem Property Getters
  Object.defineProperty(core, "DEFAULT_MODEL_LADDER", {
    get: function() {
      var fleet = getFleet_();
      return fleet && fleet.DEFAULT_MODEL_LADDER ? fleet.DEFAULT_MODEL_LADDER.slice() : [];
    },
    enumerable: true,
    configurable: true
  });
  Object.defineProperty(core, "GeminiFleet", {
    get: function() { return getFleet_(); },
    enumerable: true,
    configurable: true
  });
  Object.defineProperty(core, "DriveMetadata", {
    get: function() { return getDriveMetadata_(); },
    enumerable: true,
    configurable: true
  });
  Object.defineProperty(core, "DriveUtils", {
    get: function() { return getDriveUtils_(); },
    enumerable: true,
    configurable: true
  });
  Object.defineProperty(core, "SheetKit", {
    get: function() { return getSheetKit_(); },
    enumerable: true,
    configurable: true
  });
  Object.defineProperty(core, "Harness", {
    get: function() { return getHarness_(); },
    enumerable: true,
    configurable: true
  });

  return core;
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    SparkCore: SparkCore,
    get GeminiFleet() { return getFleet_(); },
    get DriveMetadata() { return getDriveMetadata_(); },
    get DriveUtils() { return getDriveUtils_(); },
    get SheetKit() { return getSheetKit_(); },
    get Harness() { return getHarness_(); }
  };
}
