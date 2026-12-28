Google Apps Script: Autonomous Writing Style & Tone Reference Index Architecture (Code.gs)
System Location: Google Drive / gemini-spark
Filename: Writing_Style_Index_Automation_Code.gs.md
Live Apps Script Project: Writing-Style-Index-Automation (1yuepYNbNxeZmYvy7LfmNeN6k1XgKgn-jWNA3nNkHlWgAXdEPfbIzDIwu)
Target Spreadsheet: Writing Style & Tone Reference Index (1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8)
Effective Date: October 30, 2026
Runtime: Google Apps Script (V8 Engine) + gemini-2.5-flash


________________


1. Overview & Architecture
This Google Apps Script solution provides an autonomous, token-efficient, and self-maintaining pipeline for indexing, analyzing, and categorizing writing samples across Google Drive, Gmail (`in:sent`), and Drive Comments/Replies into the centralized Writing Style & Tone Reference Index. It supports multi-format text extraction across Google Workspace (Docs, Slides), Markdown, plain text, sent emails (via `scanSentEmails`, wired into `runScanBatch()` with `pageToken` pagination), and Drive comments/replies (via `scanDriveCommentsForFile`, wired into `runScanBatch()` with non-user author and empty-action pre-filtering). It consolidates the v1 incremental delta scanner and the v2 autonomous pipeline while enforcing all rules in the sheet's Rules & Guidelines tab.
Key Architectural Pillars
1. Rule 0 Mandatory Pagination & Historical Backfill: First scans files modified within the delta window (modifiedDate > startIso). If fewer than `DEFAULT_CONFIG.BATCH_SIZE` (10) unprocessed files are found in the recent delta window, automatically continues paginating through the historical Google Drive corpus (Document and Presentation files).
2. Dynamic Zero-Token Gatekeeping & Rule 2 Authorship Screening: Before invoking Gemini, deterministic pre-filters evaluate file ownership (wryenmeek@gmail.com), excluded parent folders, title keywords, and word count (>= 150 words). Unsuitable or third-party files are logged to Rejected Files with complete audit metadata without incurring LLM token costs.
3. Rule 1 GenAI & Automated Artifact Disambiguation: Both deterministic heuristics and Gemini structured schema evaluation actively screen for AI-generated artifacts (Gemini Deep Research whitepapers, automated speech-to-text transcripts, LLM-generated specs) and route them to Rejected Files with Author / Generator = 'Gemini / GenAI Agent' and full Audience/Topic/Style/Tone metadata (Rule 4).
4. Per-Folder Auto-Discovered Exclusions: Monitors rejection counts per parent folder ID (recorded in the Notes column of Rejected Files). When a specific non-root folder accumulates >= 3 rejections, that folder ID is automatically added to EXCLUDED_FOLDER_IDS in System_Config.
5. Controlled Taxonomy Alignment (Rule 5) & 1-Click Synonym Consolidation: Cross-references and extends the Audiences (Term, Description, Example), Topics, Styles, and Tones (Term, Description) tabs. When monthly synonym proposals in Taxonomy_Proposals are marked APPROVED, applyApprovedTaxonomyMerges() automatically rewrites matching terms across Master Index and consolidates the taxonomy tabs.
6. Automated Data Hygiene & Remediation (remediateStyleIndexSheet): Automatically normalizes legacy float/Excel serial dates (2020.0, 46241.0) into clean YYYY / YYYY-MM-DD strings, deduplicates repeated URLs in Master Index, and backfills missing descriptions in Audiences, Topics, Styles, and Tones.


________________


2. Spreadsheet Tabs & Schema Specification
The master Google Sheet (1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8) uses the following tabs:


* Master Index (10 cols): Row 1 banner, Row 2 headers (Document Title, Year/Date, Target Audience, Primary Topic, Style Characteristics, Tone Markers, Key Excerpts / Quotes, Source URL, Strategic Notes, Modality). Existing tabs missing column 10 are migrated automatically by `ensureModalityHeaders()`.
* Rules & Guidelines & Maintenance & Workflow: Canonical governance SOPs.
* Audiences: (Term, Description, Example)
* Topics, Styles, Tones: (Term, Description)
* Rejected Files: (File Title, Date Assessed, Author / Generator, Rejection Category, Target Audience, Primary Topic, Style Characteristics, Tone Markers, Detailed Rejection Reason, File ID / URL, Notes)
* Review_Queue (13 cols): (Document Title, File URL, File ID, Year/Date, AI Suggested Target Audience, AI Suggested Primary Topic, AI Suggested Style Characteristics, AI Suggested Tone Markers, AI Suggested Key Quotes, AI Suggested Strategic Notes, AI Confidence, Review Status, Modality). Existing tabs missing column 13 are migrated automatically by `ensureModalityHeaders()`.
* System_Config: Manages dynamic runtime settings including EXCLUDED_FOLDER_IDS (including Campaign Generated Documents 10tPOp6kaCSb99sDpwUqdgX3tiCEQ3oS7) and RATE_LIMIT_DELAY_MS (12,500 ms delay between Gemini calls to enforce <5 RPM on Free Tier quota). Auto-created with Taxonomy_Proposals and Evals_Log by loadSystemConfig(ss) if absent.


________________


3. Setup & Deployment Instructions
1. Open the Writing Style & Tone Reference Index and select Extensions > Apps Script (or open Writing-Style-Index-Automation).
2. Go to Project Settings (gear icon) > Script Properties, and add GEMINI_API_KEY with your Google AI Studio key.
3. Run testDryRun once to verify permissions, initialize System_Config, Taxonomy_Proposals, and Evals_Log, and execute remediateStyleIndexSheet.
4. Run setupAllTriggers once to automatically install the daily scan, daily approval/taxonomy sync, weekly review task, and monthly taxonomy clustering triggers.


________________


4. Complete Production Source Code (Code.gs)

```javascript
/**
 * Autonomous Writing Style & Tone Reference Index System (Consolidated v2.2)
 * Master Spreadsheet ID: 1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8
 */

const FALLBACK_MODEL_LADDER = [
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-pro-latest'
];

const DEFAULT_CONFIG = {
  SPREADSHEET_ID: '1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8',
  PRIMARY_USER_EMAIL: 'wryenmeek@gmail.com',
  GEMINI_MODEL: (typeof SparkCore !== "undefined" && SparkCore.DEFAULT_MODEL_LADDER && SparkCore.DEFAULT_MODEL_LADDER.length > 0)
    ? SparkCore.DEFAULT_MODEL_LADDER[0]
    : FALLBACK_MODEL_LADDER[0],
  MODEL_LADDER: (typeof SparkCore !== "undefined" && SparkCore.DEFAULT_MODEL_LADDER && SparkCore.DEFAULT_MODEL_LADDER.length > 0)
    ? SparkCore.DEFAULT_MODEL_LADDER
    : FALLBACK_MODEL_LADDER,
  CONFIDENCE_THRESHOLD: 0.90,
  AI_REJECTION_CONFIDENCE_THRESHOLD: 0.90,
  MIN_WORD_COUNT: 150,
  MAX_TEXT_LENGTH: 8000,
  BATCH_SIZE: 10,
  MAX_RUN_TIME_MS: 240000,
  SCAN_WINDOW_DAYS: 7,
  RATE_LIMIT_DELAY_MS: 12500,
  // Cold-start seed mirrored from System_Config (System_Config remains authoritative at runtime).
  EXCLUDED_FOLDER_IDS: [
    '1XQyRsEx8gQl8idUv_UhfRMYxS9dIx0tk', // gemini-spark (system automation docs)
    '1pkvyPz6_VGhLS2HS7mcpeAyg3Plz3rvF', // Taxes/2025/Receipts
    '1tAcCCcSOrv4Yprrm6IrjWKB00fJc9-wX', // Taxes/2026/Receipts
    '1qrsATL6edhrjs3HsY_R73ekoJdBm3nNP', // gemini-spark/Skill Resources - campaign-entity-extraction
    '15TIEp5gO2ISjeDkWS74jNL7YZgN8ex3T', // Knowledge_Graph_Template
    '1yoerVYZVQnVidnsV1uPUuM9au9jy4Bz6', // Knowledge_Graph_Template/references
    '1jaqh16D4X0aTGuBW5ars58i8HZMMi7fi', // Knowledge_Graph_Template/scripts
    '1YmM0A0NHZIDyUC1AWHelr8lzdaJPwZvv', // Knowledge_Graph_Template/tests
    '1t6LIr-rc01G0H_2stxGOjCurldcwq6P9', // Knowledge_Graph_Template/assets/seeds
    '1qhSl0j21AkEcQiktdHU7ZVWU22skyab5', // Knowledge_Graph_Template/assets/schemas
    '1YECmZ3sMeAttBS2OTR_8WJaa_Bt5mO4b', // MCDM_Archive_Knowledge_Graph
    '1_0xhMV6s56h_nUJ2RN99h0Qo_7-zUv2h', // MCDM_Archive_Knowledge_Graph/references
    '1v9uyJ_rnGGUsuytisYKH6YcM1nF60dkT'  // MCDM_Archive_Knowledge_Graph/assets/seeds
  ],
  // Folder IDs excluded only for files created on or after the ISO date cutoff (YYYY-MM-DD, UTC).
  // Preserves pre-2026 human-written Job-Search samples while skipping newer AI-assisted drafts.
  EXCLUDED_FOLDER_IDS_AFTER: {
    '1wMdrh4vcjcoOvtZ_4EmwsTA_LPenUrVN': '2026-01-01', // Job-Search/Master-Assets
    '1q4AlOq1ZaYxR6YIponAa5Br-VHEfatWc': '2026-01-01', // Job-Search/Applications
    '1kTNBcq1JIztGdxVUMWW8loiKoweQtdub': '2026-01-01'  // Job-Search
  },
  EXCLUDED_TITLE_KEYWORDS: [
    'receipt', 'invoice', 'outline', 'draft_temp', 'expense', 'billing',
    'raw_transcript', 'cleaned_transcript', 'statblock', 'code.gs'
  ],
  // Title prefixes for self-referential style artifacts and calendar auto-replies (never Wryen's prose samples)
  EXCLUDED_TITLE_PREFIXES: [
    'Writing Style Guide - Voice Card',
    '2017–2026 Workspace Corpus Sample',
    '2017-2026 Workspace Corpus Sample',
    'Accepted:', 'Declined:', 'Tentative:', 'Updated invitation:', 'Canceled event:'
  ],
  CONTINUATION_DELAY_MS: 60 * 1000,
  // Display-name fallback when Drive omits me/emailAddress on a revision or comment author
  AUTHOR_DISPLAY_NAMES: ['Wryen Meek'],
  // A file whose Gemini classification fails for a file-specific reason (not quota, API key/auth or a transient
  // 5xx/network error) this many times is logged to Rejected Files and
  // skipped, so a persistently failing file cannot hold the delta cursor (LAST_RUN_TIMESTAMP) back forever.
  MAX_CLASSIFICATION_ATTEMPTS: 3,
  SHEETS: {
    MASTER_INDEX: 'Master Index',
    REVIEW_QUEUE: 'Review_Queue',
    REJECTED_LOG: 'Rejected Files',
    SYSTEM_CONFIG: 'System_Config',
    TAXONOMY_PROPOSALS: 'Taxonomy_Proposals',
    EVALS_LOG: 'Evals_Log',
    AUDIENCES: 'Audiences',
    TOPICS: 'Topics',
    STYLES: 'Styles',
    TONES: 'Tones'
  }
};

/**
 * Column contract for the tabs this pipeline writes rows into.
 * Every row builder, header writer, and 1-based column index in this file must agree with these lists;
 * test/writing_style_index.test.ts enforces it. Master Index has a banner in row 1 and these headers in row 2.
 */
const SHEET_COLUMNS = {
  MASTER_INDEX: [
    'Document Title', 'Year/Date', 'Target Audience', 'Primary Topic',
    'Style Characteristics', 'Tone Markers', 'Key Excerpts / Quotes',
    'Source URL', 'Strategic Notes', 'Modality'
  ],
  REVIEW_QUEUE: [
    'Document Title', 'File URL', 'File ID', 'Year/Date',
    'AI Suggested Target Audience', 'AI Suggested Primary Topic',
    'AI Suggested Style Characteristics', 'AI Suggested Tone Markers',
    'AI Suggested Key Quotes', 'AI Suggested Strategic Notes',
    'AI Confidence', 'Review Status', 'Modality'
  ],
  REJECTED_LOG: [
    'File Title', 'Date Assessed', 'Author / Generator', 'Rejection Category',
    'Target Audience', 'Primary Topic', 'Style Characteristics', 'Tone Markers',
    'Detailed Rejection Reason', 'File ID / URL', 'Notes'
  ],
  TAXONOMY_PROPOSALS: ['Category', 'Proposed Consolidated Term', 'Terms to Merge', 'Status']
};

/**
 * Installs all recurring triggers (Daily Scan, Daily Approval Sync, Weekly Task, Monthly Clustering)
 */
function setupAllTriggers() {
  const handlers = [
    'scanAndIndexWritingSamples',
    'syncApprovedReviewsFromQueue',
    'syncWeeklyReviewTasks',
    'runMonthlyTaxonomyClustering',
    'dailyStyleIndexUpdate',
    'continueBackfillScan'
  ];

  if (typeof SparkCore !== "undefined" && SparkCore.clearTriggers) {
    SparkCore.clearTriggers(handlers);
  } else {
    ScriptApp.getProjectTriggers().forEach(t => {
      if (handlers.includes(t.getHandlerFunction())) {
        ScriptApp.deleteTrigger(t);
      }
    });
  }

  ScriptApp.newTrigger('scanAndIndexWritingSamples')
    .timeBased()
    .everyDays(1)
    .atHour(6)
    .create();

  ScriptApp.newTrigger('syncApprovedReviewsFromQueue')
    .timeBased()
    .everyDays(1)
    .atHour(7)
    .create();

  ScriptApp.newTrigger('syncWeeklyReviewTasks')
    .timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY)
    .atHour(9)
    .create();

  ScriptApp.newTrigger('runMonthlyTaxonomyClustering')
    .timeBased()
    .onMonthDay(1)
    .atHour(10)
    .create();

  Logger.log('Installed all 4 Writing Style Index automation triggers.');
}

/**
 * Parses a 0.0 - 1.0 System_Config value; blank, non-numeric, or out-of-range input returns fallback.
 */
function parseUnitIntervalSetting(val, fallback) {
  const s = String(val === undefined || val === null ? '' : val).trim();
  if (s === '') return fallback;
  const n = Number(s);
  return (isFinite(n) && n >= 0 && n <= 1) ? n : fallback;
}

/**
 * Loads dynamic runtime settings from System_Config tab (creating auxiliary tabs if absent).
 */
function loadSystemConfig(ss) {
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  let sheet = ss.getSheetByName(DEFAULT_CONFIG.SHEETS.SYSTEM_CONFIG);
  if (!sheet) {
    sheet = ss.insertSheet(DEFAULT_CONFIG.SHEETS.SYSTEM_CONFIG);
    appendRowsInBatch(sheet, [
      ['Setting Key', 'Value', 'Description'],
      ['EXCLUDED_FOLDER_IDS', DEFAULT_CONFIG.EXCLUDED_FOLDER_IDS.join(','), 'Comma-separated Google Drive folder IDs'],
      ['EXCLUDED_TITLE_KEYWORDS', DEFAULT_CONFIG.EXCLUDED_TITLE_KEYWORDS.join(','), 'Comma-separated lower-case title triggers'],
      ['CONFIDENCE_THRESHOLD', String(DEFAULT_CONFIG.CONFIDENCE_THRESHOLD), 'Min score for auto-indexing (0.0 - 1.0)'],
      ['AI_REJECTION_CONFIDENCE_THRESHOLD', String(DEFAULT_CONFIG.AI_REJECTION_CONFIDENCE_THRESHOLD), 'Min Rule 1 pre-screen confidence to reject a file as AI-generated (0.0 - 1.0)'],
      ['GEMINI_MODEL', DEFAULT_CONFIG.GEMINI_MODEL, 'Gemini Model endpoint name'],
      ['GEMINI_MODEL_LADDER', DEFAULT_CONFIG.MODEL_LADDER.join(','), 'Comma-separated Gemini model rotation ladder'],
      ['SCAN_WINDOW_DAYS', String(DEFAULT_CONFIG.SCAN_WINDOW_DAYS), 'Lookback window for updated Drive files']
    ]);
    sheet.getRange(1, 1, 1, 3).setFontWeight('bold');
    sheet.setFrozenRows(1);
  } else {
    const rows = sheet.getDataRange().getValues();
    for (let i = 1; i < rows.length; i++) {
      const key = String(rows[i][0]).trim();
      const val = String(rows[i][1]).trim();
      if (!key) continue;
      if (key === 'EXCLUDED_FOLDER_IDS') {
        config.EXCLUDED_FOLDER_IDS = val ? val.split(',').map(s => s.trim()).filter(Boolean) : [];
      } else if (key === 'EXCLUDED_TITLE_KEYWORDS') {
        config.EXCLUDED_TITLE_KEYWORDS = val ? val.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : [];
      } else if (key === 'CONFIDENCE_THRESHOLD') {
        config.CONFIDENCE_THRESHOLD = parseFloat(val) || DEFAULT_CONFIG.CONFIDENCE_THRESHOLD;
      } else if (key === 'AI_REJECTION_CONFIDENCE_THRESHOLD') {
        config.AI_REJECTION_CONFIDENCE_THRESHOLD = parseUnitIntervalSetting(val, DEFAULT_CONFIG.AI_REJECTION_CONFIDENCE_THRESHOLD);
      } else if (key === 'GEMINI_MODEL') {
        config.GEMINI_MODEL = val || DEFAULT_CONFIG.GEMINI_MODEL;
      } else if (key === 'GEMINI_MODEL_LADDER') {
        config.MODEL_LADDER = val ? val.split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_CONFIG.MODEL_LADDER;
      } else if (key === 'SCAN_WINDOW_DAYS') {
        config.SCAN_WINDOW_DAYS = parseInt(val, 10) || DEFAULT_CONFIG.SCAN_WINDOW_DAYS;
      } else if (key === 'RATE_LIMIT_DELAY_MS') {
        config.RATE_LIMIT_DELAY_MS = parseInt(val, 10) || DEFAULT_CONFIG.RATE_LIMIT_DELAY_MS;
      }
    }
  }

  try {
    const scriptProps = PropertiesService.getScriptProperties();
    const customLadder = scriptProps ? scriptProps.getProperty('GEMINI_MODEL_LADDER') : null;
    if (customLadder) {
      config.MODEL_LADDER = customLadder.split(',').map(s => s.trim()).filter(Boolean);
    }
  } catch (_e) {
    Logger.log('[WARN] Could not read GEMINI_MODEL_LADDER script property: ' + ((_e && _e.message) || _e));
  }

  ensureAuxiliaryTabsExist(ss, config);
  return config;
}

function ensureModalityHeaders(ss, config) {
  const targets = [
    { sheetName: config.SHEETS.MASTER_INDEX, row: 2, col: SHEET_COLUMNS.MASTER_INDEX.length },
    { sheetName: config.SHEETS.REVIEW_QUEUE, row: 1, col: SHEET_COLUMNS.REVIEW_QUEUE.length }
  ];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const sheet = ss.getSheetByName(t.sheetName);
    if (!sheet || sheet.getLastRow() < t.row) continue;
    const cell = sheet.getRange(t.row, t.col, 1, 1);
    const current = cell.getValues();
    const val = current && current[0] ? current[0][0] : '';
    if (String(val || '').trim() !== 'Modality') {
      cell.setValues([['Modality']]);
      if (typeof cell.setFontWeight === 'function') cell.setFontWeight('bold');
    }
  }
}

/**
 * Ensures Review_Queue, Taxonomy_Proposals, and Evals_Log exist with standard headers
 */
function ensureAuxiliaryTabsExist(ss, config) {
  let queueSheet = ss.getSheetByName(config.SHEETS.REVIEW_QUEUE);
  if (!queueSheet) {
    queueSheet = ss.insertSheet(config.SHEETS.REVIEW_QUEUE);
    const headers = SHEET_COLUMNS.REVIEW_QUEUE.slice();
    appendRowsInBatch(queueSheet, [headers]);
    queueSheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    queueSheet.setFrozenRows(1);
  }
  ensureModalityHeaders(ss, config);
  try {
    const statusRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'INDEXED', 'REJECTED_ARCHIVED'], true)
      .setAllowInvalid(false)
      .build();
    queueSheet.getRange(2, 12, 999, 1).setDataValidation(statusRule);
  } catch (_e) {
    Logger.log('[WARN] Could not apply Review_Queue data validation: ' + ((_e && _e.message) || _e));
  }

  let proposalsSheet = ss.getSheetByName(config.SHEETS.TAXONOMY_PROPOSALS);
  if (!proposalsSheet) {
    proposalsSheet = ss.insertSheet(config.SHEETS.TAXONOMY_PROPOSALS);
    appendRowsInBatch(proposalsSheet, [SHEET_COLUMNS.TAXONOMY_PROPOSALS.slice()]);
    proposalsSheet.getRange(1, 1, 1, 4).setFontWeight('bold');
    proposalsSheet.setFrozenRows(1);
  }
  try {
    const proposalRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CONSOLIDATED'], true)
      .setAllowInvalid(false)
      .build();
    proposalsSheet.getRange(2, 4, 999, 1).setDataValidation(proposalRule);
  } catch (_e) {
    Logger.log('[WARN] Could not apply Taxonomy_Proposals data validation: ' + ((_e && _e.message) || _e));
  }

  let evalSheet = ss.getSheetByName(config.SHEETS.EVALS_LOG);
  if (!evalSheet) {
    evalSheet = ss.insertSheet(config.SHEETS.EVALS_LOG);
    appendRowsInBatch(evalSheet, [['Timestamp', 'Doc Title', 'Doc ID', 'AI Suggested', 'Human Final', 'Action Type']]);
    evalSheet.getRange(1, 1, 1, 6).setFontWeight('bold');
    evalSheet.setFrozenRows(1);
  }
}

/**
 * Main daily pipeline entry point. Holds the script lock so the daily trigger and a backfill
 * continuation trigger never scan at the same time.
 */
function scanAndIndexWritingSamples() {
  const lock = (typeof LockService !== 'undefined') ? LockService.getScriptLock() : null;
  if (lock && !lock.tryLock(1000)) {
    Logger.log('[LOCKED] Another Writing Style Index scan is running; skipping this invocation.');
    return;
  }
  try {
    runScanBatch();
  } finally {
    if (lock) lock.releaseLock();
  }
}

/**
 * Handler for the one-shot continuation trigger installed by scheduleBackfillContinuation().
 * Kept separate from scanAndIndexWritingSamples so clearing continuation triggers never removes the daily trigger.
 */
function continueBackfillScan() {
  scanAndIndexWritingSamples();
}

/**
 * One scan batch over Drive files (with Rule 0 historical backfill).
 * The delta window only advances once the delta pass is exhausted, and the historical pass resumes from a
 * PropertiesService cursor (BACKFILL_CONTINUATION_TOKEN). While work remains, a 1-minute continuation
 * trigger is scheduled; a 429/quota failure halts the chain without advancing either cursor. A Gemini API
 * key/auth failure halts the same way, and a transient failure (5xx, network) halts the batch with both cursors
 * kept; neither counts against the file. A file whose classification fails for a file-specific reason
 * MAX_CLASSIFICATION_ATTEMPTS times is logged to Rejected Files and skipped, so it cannot keep the delta pass
 * from finishing.
 */
function runScanBatch() {
  PRESCREEN_RUN_STATE.disabledReason = null;
  const ss = SpreadsheetApp.openById(DEFAULT_CONFIG.SPREADSHEET_ID);
  const config = loadSystemConfig(ss);
  const existingFileIds = getIndexedFileIds(ss, config);

  const scriptProps = PropertiesService.getScriptProperties();
  if (!scriptProps.getProperty('SHEET_REMEDIATED_V2_2')) {
    remediateStyleIndexSheet(ss, config);
    scriptProps.setProperty('SHEET_REMEDIATED_V2_2', 'true');
  }

  const lastRunIso = scriptProps.getProperty('LAST_RUN_TIMESTAMP');
  const now = new Date();
  const fallbackLookback = new Date(now.getTime() - (config.SCAN_WINDOW_DAYS * 24 * 60 * 60 * 1000));
  const startDate = lastRunIso ? new Date(lastRunIso) : fallbackLookback;
  const isoDate = startDate.toISOString();

  const mimeFilter =
    "(mimeType = 'application/vnd.google-apps.document' or " +
    "mimeType = 'application/vnd.google-apps.presentation' or " +
    "mimeType = 'text/plain' or " +
    "mimeType = 'text/markdown')";

  // Phase 1A: Recent delta query (`modifiedDate` in Drive API v2)
  const deltaQuery = "modifiedDate > '" + isoDate + "' and trashed = false and " + mimeFilter;
  // Phase 1B: Rule 0 Historical Backfill query (if delta yields < BATCH_SIZE unprocessed files)
  const historicalQuery = "trashed = false and " + mimeFilter;

  const masterRows = [];
  const rejectedRows = [];
  const queueRows = [];
  const todayStr = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  let geminiEvaluatedCount = 0;
  let scannedCount = 0;
  let haltReason = null; // 'budget' | 'quota' | 'auth' | 'transient' | null
  const zeroTokenScanLimit = Math.max(50, config.BATCH_SIZE * 5);

  const budget = typeof SparkCore !== "undefined" && SparkCore.createExecutionBudget
    ? SparkCore.createExecutionBudget(config.MAX_RUN_TIME_MS || 240000)
    : null;

  const maxClassificationAttempts = config.MAX_CLASSIFICATION_ATTEMPTS || DEFAULT_CONFIG.MAX_CLASSIFICATION_ATTEMPTS;
  const classificationFailures = loadClassificationFailures(scriptProps);

  const filesForComments = [];

  function isZeroTokenExcludedForComments(file) {
    const fileName = file.getName();
    const parentId = getPrimaryParentId(file);
    return (
      isExcludedTitlePrefix(fileName, config.EXCLUDED_TITLE_PREFIXES) ||
      isFolderExcluded(file, config.EXCLUDED_FOLDER_IDS) ||
      isFolderExcludedByCutoff(parentId, file, config.EXCLUDED_FOLDER_IDS_AFTER) ||
      isTitleExcluded(fileName, config.EXCLUDED_TITLE_KEYWORDS) ||
      isAiTaggedInDescription(file)
    );
  }

  function processFileIterator(files) {
    while (files.hasNext() && geminiEvaluatedCount < config.BATCH_SIZE && scannedCount < zeroTokenScanLimit) {
      if (budget && budget.isTimeExpiring()) {
        Logger.log('[BUDGET_EXPIRED] Execution runtime budget limit reached (' + (budget.getElapsedMs() / 1000).toFixed(1) + 's). Halting scan safely.');
        haltReason = 'budget';
        break;
      }
      const file = files.next();
      const fileId = file.getId();
      if (existingFileIds.has(fileId)) {
        if (!isZeroTokenExcludedForComments(file)) {
          filesForComments.push(file);
        }
        continue;
      }

      existingFileIds.add(fileId);
      scannedCount++;

      const fileName = file.getName();
      const fileUrl = file.getUrl();
      const ownerEmail = file.getOwner() ? file.getOwner().getEmail() : 'Unknown';
      const parentId = getPrimaryParentId(file);
      // Ownership gates RULE 2 (below) and, through canTagFile, every description tag write.
      const isOwned = ownerEmail.toLowerCase() === config.PRIMARY_USER_EMAIL.toLowerCase();
      recordFileOwnership(fileId, isOwned);
      let authorship = null;

      // Zero-Token Self-Referential Style Artifact & Calendar Auto-Reply Gatekeeper
      if (isExcludedTitlePrefix(fileName, config.EXCLUDED_TITLE_PREFIXES)) {
        rejectedRows.push([
          fileName,
          todayStr,
          'Wryen Meek / Automated System',
          'Zero-Token Gatekeeper Filter',
          'Self & Operations',
          'Self-Referential Style Artifact / Calendar Auto-Reply',
          'Structured Reference / Template',
          'Functional & Objective',
          'Excluded by title prefix (self-referential style guide, corpus sample, or calendar auto-reply).',
          fileUrl,
          'Excluded [FolderID:' + parentId + ']'
        ]);
        continue;
      }

      // Zero-Token Folder & Title Gatekeeper
      if (
        isFolderExcluded(file, config.EXCLUDED_FOLDER_IDS) ||
        isFolderExcludedByCutoff(parentId, file, config.EXCLUDED_FOLDER_IDS_AFTER) ||
        isTitleExcluded(fileName, config.EXCLUDED_TITLE_KEYWORDS)
      ) {
        rejectedRows.push([
          fileName,
          todayStr,
          'Wryen Meek / Automated System',
          'Zero-Token Gatekeeper Filter',
          'Self & Operations',
          'Administrative / Operational Artifact',
          'Structured Reference / Template',
          'Functional & Objective',
          'Excluded by folder boundary or title keyword filter.',
          fileUrl,
          'Excluded [FolderID:' + parentId + ']'
        ]);
        continue;
      }

      // Zero-Token AI-Generated JSONL Description Gatekeeper (Rule 1)
      if (isAiTaggedInDescription(file)) {
        rejectedRows.push([
          fileName,
          todayStr,
          'Gemini / GenAI Agent',
          'AI-Generated / GenAI Artifact',
          'Self & Operations',
          'AI-Generated Document',
          'Automated / GenAI Output',
          'Functional & Objective',
          'Excluded by zero-token AI-generated JSONL description tag (Rule 1).',
          fileUrl,
          'Excluded [FolderID:' + parentId + ']'
        ]);
        continue;
      }

      filesForComments.push(file);

      // RULE 2: Human Authorship & Provenance Verification
      // Non-owned files stay in the pipeline only when Drive shows Wryen revisions (then they route to Review_Queue).
      // The revision check costs Drive API calls, so it runs after the free title/folder/description filters above.
      if (!isOwned) {
        authorship = verifyAuthorship(file, config, false);
        if (authorship.status === AUTHORSHIP.NOT_AUTHOR) {
          rejectedRows.push([
            fileName,
            todayStr,
            ownerEmail,
            'Non-Wryen Author / Shared Document',
            'External Collaborators',
            'Third-Party Shared Material',
            'Collaborator Document',
            'Neutral & Informational',
            'Owned by ' + ownerEmail + '; ' + authorship.evidence + '; fails Rule 2 (requires Wryen authorship).',
            fileUrl,
            'Excluded [FolderID:' + parentId + ']'
          ]);
          continue;
        }
      }

      const textContent = extractFileText(file, config.MAX_TEXT_LENGTH);

      // Zero-Token AI-Generated Provenance Marker Gatekeeper (Rule 1)
      if (hasAiProvenanceMarker(textContent)) {
        try {
          tagAsAiGenerated(fileId, 'gemini_spark', []);
        } catch (_tagErr) {
          Logger.log('[WARN] tagAsAiGenerated failed for ' + fileId + ': ' + ((_tagErr && _tagErr.message) || _tagErr));
        }
        rejectedRows.push([
          fileName,
          todayStr,
          'Gemini / GenAI Agent',
          'AI-Generated / GenAI Artifact',
          'Self & Operations',
          'AI-Generated Document',
          'Automated / GenAI Output',
          'Functional & Objective',
          'Excluded by zero-token embedded provenance marker (Rule 1).',
          fileUrl,
          'Excluded [FolderID:' + parentId + ']'
        ]);
        continue;
      }

      const wordCount = countWords(textContent);

      // RULE 3: Substantiality & Quality Threshold (>= 150 words)
      if (wordCount < config.MIN_WORD_COUNT) {
        rejectedRows.push([
          fileName,
          todayStr,
          isOwned ? 'Wryen Meek (' + ownerEmail + ')' : ownerEmail,
          'Below Minimum Length / Non-Substantive',
          'Self',
          'Working Notes / Short Fragment',
          'Short Fragment (< 150 words)',
          'Informal & Concise',
          'Word count (' + wordCount + ' words) below 150-word threshold; fails Rule 3.',
          fileUrl,
          'Excluded [FolderID:' + parentId + ']'
        ]);
        autoDiscoverExclusion(ss, parentId, rejectedRows);
        continue;
      }

      // RULE 1 pre-screen via gemini-decision-1 (0 output tokens); null falls through to full extraction
      const prescreen = prescreenRule1WithDecisions(textContent, fileName, config);
      if (prescreen && prescreen.isAiGenerated) {
        // Never stamp metadata onto a file someone else owns.
        if (isOwned) {
          try {
            tagAsAiGenerated(fileId, 'gemini_decision', []);
          } catch (_tagErr) {
            Logger.log('[WARN] tagAsAiGenerated failed for ' + fileId + ': ' + ((_tagErr && _tagErr.message) || _tagErr));
          }
        }
        rejectedRows.push([
          fileName,
          todayStr,
          'Gemini / GenAI Agent',
          'AI-Generated / GenAI Artifact',
          'Self & Operations',
          'AI-Generated Document',
          'Automated / GenAI Output',
          'Functional & Objective',
          'Excluded by gemini-decision-1 Rule 1 pre-screen (confidence ' + prescreen.confidence.toFixed(2) + ').',
          fileUrl,
          'Excluded [FolderID:' + parentId + ']'
        ]);
        autoDiscoverExclusion(ss, parentId, rejectedRows);
        continue;
      }

      // Evaluate with Gemini 3.8 Flash (including Rule 1 GenAI artifact screening)
      try {
        geminiEvaluatedCount++;
        const classification = classifySampleWithGemini(textContent, fileName, config, budget);
        if (prescreen && prescreen.hasAmbiguity) classification.hasAmbiguity = true;

        // RULE 1: GenAI & Automated Output Disambiguation
        if (classification.isAiGenerated) {
          try {
            tagAsAiGenerated(fileId, 'gemini_classifier', [classification.topic]);
          } catch (_tagErr) {
            Logger.log('[WARN] tagAsAiGenerated failed for ' + fileId + ': ' + ((_tagErr && _tagErr.message) || _tagErr));
          }
          rejectedRows.push([
            fileName,
            todayStr,
            'Gemini / GenAI Agent',
            'AI-Generated / GenAI Artifact',
            classification.audience,
            classification.topic,
            classification.style,
            classification.tone,
            classification.rejectionReason || 'Identified as GenAI-generated or automated output; fails Rule 1.',
            fileUrl,
            'Excluded [FolderID:' + parentId + ']'
          ]);
          autoDiscoverExclusion(ss, parentId, rejectedRows);
          continue;
        }

        const isHighConfidence = classification.confidenceScore >= config.CONFIDENCE_THRESHOLD && !classification.hasAmbiguity;
        // Owned files are only checked for other editors' revisions when they could auto-index.
        if (!authorship && isHighConfidence) authorship = verifyAuthorship(file, config, true);
        const isSoleAuthor = !!authorship && authorship.status === AUTHORSHIP.SOLE;
        const docYear = Utilities.formatDate(file.getDateCreated(), Session.getScriptTimeZone(), 'yyyy');

        const modality = getFileModality(file);
        if (isHighConfidence && isSoleAuthor) {
          try {
            tagAsHumanAuthored(file, classification);
          } catch (_tagErr) {
            Logger.log('[WARN] tagAsHumanAuthored failed for ' + fileId + ': ' + ((_tagErr && _tagErr.message) || _tagErr));
          }
          masterRows.push([
            fileName,
            docYear,
            classification.audience,
            classification.topic,
            classification.style,
            classification.tone,
            classification.exemplaryQuote,
            fileUrl,
            classification.strategicNotes,
            modality
          ]);
          syncTaxonomy(ss, config, classification, fileName, docYear);
          logEvalRecord(ss, config, file, classification, 'AUTO_INDEXED');
        } else {
          queueRows.push([
            fileName,
            fileUrl,
            fileId,
            docYear,
            classification.audience,
            classification.topic,
            classification.style,
            classification.tone,
            classification.exemplaryQuote,
            classification.strategicNotes,
            classification.confidenceScore,
            'PENDING_REVIEW',
            modality
          ]);
          logEvalRecord(ss, config, file, classification,
            authorship && authorship.status === AUTHORSHIP.CO_AUTHORED ? 'QUEUED_CO_AUTHORED' : 'QUEUED_FOR_REVIEW');
        }
        delete classificationFailures[fileId];
        if (!budget || !budget.isTimeExpiring()) {
          Utilities.sleep(config.RATE_LIMIT_DELAY_MS || 12500);
        }
      } catch (classifyErr) {
        const errStr = classifyErr.toString();
        const failureKind = classifyGeminiFailure(errStr);
        if (failureKind === 'auth') {
          // A bad, expired or missing API key fails every file the same way: halt, and never count it against the file.
          handleScriptError(ss, config, 'Gemini API Key or Auth Error (Pipeline Paused)', classifyErr);
          Logger.log('Breaking out of file processing loop due to a Gemini API key/auth error.');
          haltReason = 'auth';
          break;
        } else if (failureKind === 'quota') {
          handleScriptError(ss, config, 'Gemini API Quota Exhausted (Pipeline Paused)', classifyErr);
          Logger.log('Breaking out of file processing loop due to Gemini API quota exhaustion.');
          // callGeminiAPI also gives up (with a quota-worded error) when the run's time budget expires
          haltReason = (budget && budget.isTimeExpiring()) ? 'budget' : 'quota';
          break;
        } else if (failureKind === 'transient') {
          // A 5xx or network failure is an outage, not a problem with this file: stop the batch, keep the cursors.
          handleScriptError(ss, config, 'Gemini API Transient Error (Batch Halted)', classifyErr);
          Logger.log('Breaking out of file processing loop due to a transient Gemini API error; the file is retried next run.');
          haltReason = (budget && budget.isTimeExpiring()) ? 'budget' : 'transient';
          break;
        } else {
          handleScriptError(ss, config, 'Classification failure: ' + fileName, classifyErr);
          const attempts = (classificationFailures[fileId] || 0) + 1;
          if (attempts >= maxClassificationAttempts) {
            delete classificationFailures[fileId];
            rejectedRows.push([
              fileName,
              todayStr,
              isOwned ? 'Wryen Meek (' + ownerEmail + ')' : ownerEmail,
              'Classification Failed Repeatedly',
              'Self & Operations',
              'Unclassified Document',
              'Unclassified',
              'Neutral & Informational',
              'Gemini classification failed ' + attempts + ' times (last error: ' + errStr.slice(0, 200) +
                '); skipped so the scan can advance. Delete this row to retry the file.',
              fileUrl,
              'Excluded [FolderID:' + parentId + ']'
            ]);
          } else {
            classificationFailures[fileId] = attempts;
          }
        }
      }
    }
  }

  try {
    const deltaFiles = DriveApp.searchFiles(deltaQuery);
    const mergeScanResult = (res) => {
      if (!res) return;
      scannedCount += res.scanned || 0;
      geminiEvaluatedCount += res.evaluated || 0;
      if (res.masterRows) {
        for (let i = 0; i < res.masterRows.length; i++) masterRows.push(res.masterRows[i]);
      }
      if (res.queueRows) {
        for (let i = 0; i < res.queueRows.length; i++) queueRows.push(res.queueRows[i]);
      }
      if (res.rejectedRows) {
        for (let i = 0; i < res.rejectedRows.length; i++) rejectedRows.push(res.rejectedRows[i]);
      }
      if (res.haltReason && !haltReason) {
        haltReason = res.haltReason;
      }
    };

    processFileIterator(deltaFiles);
    const deltaExhausted = !haltReason && !deltaFiles.hasNext();
    let historicalFiles = null;
    if (deltaExhausted && geminiEvaluatedCount < config.BATCH_SIZE && scannedCount < zeroTokenScanLimit) {
      historicalFiles = openBackfillIterator(scriptProps, historicalQuery);
      processFileIterator(historicalFiles);
    }

    const commentBudgetRemaining = Math.max(0, config.BATCH_SIZE - geminiEvaluatedCount);
    if (!haltReason && (!budget || !budget.isTimeExpiring()) && commentBudgetRemaining > 0 && typeof scanDriveCommentsForFile === 'function') {
      for (let cf = 0; cf < filesForComments.length; cf++) {
        const remaining = Math.max(0, config.BATCH_SIZE - geminiEvaluatedCount);
        if (haltReason || remaining <= 0 || (budget && budget.isTimeExpiring())) break;
        const cFile = filesForComments[cf];
        try {
          const commentRes = scanDriveCommentsForFile(ss, cFile, config, existingFileIds, {
            maxEntries: remaining,
            todayStr,
            budget
          });
          mergeScanResult(commentRes);
        } catch (commentErr) {
          Logger.log('[WARN] scanDriveCommentsForFile failed for ' + cFile.getId() + ': ' + ((commentErr && commentErr.message) || commentErr));
        }
      }
    }

    const emailBudgetRemaining = Math.max(0, config.BATCH_SIZE - geminiEvaluatedCount);
    if (!haltReason && (!budget || !budget.isTimeExpiring()) && emailBudgetRemaining > 0 && typeof scanSentEmails === 'function') {
      try {
        const emailRes = scanSentEmails(ss, config, existingFileIds, {
          maxMessages: emailBudgetRemaining,
          todayStr,
          budget
        });
        mergeScanResult(emailRes);
      } catch (emailErr) {
        Logger.log('[WARN] scanSentEmails failed: ' + ((emailErr && emailErr.message) || emailErr));
      }
    }

    if (rejectedRows.length > 0) {
      appendRowsInBatch(ss.getSheetByName(config.SHEETS.REJECTED_LOG), rejectedRows);
    }
    if (masterRows.length > 0) {
      appendRowsInBatch(ss.getSheetByName(config.SHEETS.MASTER_INDEX), masterRows);
    }
    if (queueRows.length > 0) {
      appendRowsInBatch(ss.getSheetByName(config.SHEETS.REVIEW_QUEUE), queueRows);
    }
    saveClassificationFailures(scriptProps, classificationFailures);

    // Cursors advance only after this batch's rows are written, and never past a quota failure.
    if (deltaExhausted) {
      scriptProps.setProperty('LAST_RUN_TIMESTAMP', now.toISOString());
    }
    // A quota, auth or transient halt leaves the backfill cursor before the file it stopped on, so that file is retried.
    const keepBackfillCursor = haltReason === 'quota' || haltReason === 'auth' || haltReason === 'transient';
    const hasPendingBackfillToken = !!scriptProps.getProperty('BACKFILL_CONTINUATION_TOKEN');
    const backfillRemaining = historicalFiles
      ? (keepBackfillCursor ? true : saveBackfillCursor(scriptProps, historicalFiles))
      : hasPendingBackfillToken;
    const madeProgress = rejectedRows.length + masterRows.length + queueRows.length > 0;
    if (haltReason === 'quota') {
      clearBackfillContinuationTriggers();
      Logger.log('[HALT] Gemini quota exhausted; continuation chain stopped. Cursors kept for the next scheduled run.');
    } else if (haltReason === 'auth') {
      clearBackfillContinuationTriggers();
      Logger.log('[HALT] Gemini API key/auth error; continuation chain stopped. Cursors kept for the next scheduled run.');
    } else if ((!deltaExhausted || backfillRemaining) && (madeProgress || haltReason === 'budget')) {
      scheduleBackfillContinuation(config.CONTINUATION_DELAY_MS || 60 * 1000);
    } else {
      clearBackfillContinuationTriggers();
    }
    Logger.log(
      `Completed scanAndIndexWritingSamples. Scanned: ${scannedCount}, GeminiEvaluated: ${geminiEvaluatedCount}, Master: ${masterRows.length}, Queued: ${queueRows.length}, Rejected: ${rejectedRows.length}`
    );
  } catch (err) {
    handleScriptError(ss, config, 'Drive search pipeline failed', err);
  }
}

/**
 * Sorts a classification error into 'auth' (missing, invalid or expired API key; HTTP 401/403), 'quota'
 * (429 / quota-worded, including callGeminiAPI's time-budget give-up), 'transient' (HTTP 5xx or 408, or a
 * fetch/network exception) or 'file' (anything else, such as no candidate text or a non-key HTTP 400).
 * Only 'file' failures count toward MAX_CLASSIFICATION_ATTEMPTS.
 */
function classifyGeminiFailure(errStr) {
  const msg = String(errStr || '');
  if (
    msg.includes('GEMINI_API_KEY script property missing') ||
    /\(HTTP 40[13]\)/.test(msg) ||
    (/\(HTTP 400\)/.test(msg) && /API[_ ]?KEY/i.test(msg))
  ) {
    return 'auth';
  }
  if (
    msg.includes('exhausted quota') ||
    msg.includes('daily quota') ||
    msg.includes('quota/throttle exhausted') ||
    msg.includes('QUOTA') ||
    msg.includes('quota') ||
    msg.includes('429')
  ) {
    return 'quota';
  }
  if (/returned HTTP (5\d\d|408)\b/.test(msg) || msg.includes('Exception calling model')) {
    return 'transient';
  }
  return 'file';
}

/**
 * Reads the per-file count of file-specific Gemini classification failures (CLASSIFICATION_FAILURES, JSON).
 * Supports both chunked state (via SparkCore.readChunkedState) and legacy single-property JSON payloads.
 */
function loadClassificationFailures(scriptProps) {
  try {
    if (typeof SparkCore !== 'undefined' && typeof SparkCore.readChunkedState === 'function') {
      const reassembled = SparkCore.readChunkedState('CLASSIFICATION_FAILURES', {
        properties: scriptProps,
        defaultValue: null
      });
      if (reassembled && typeof reassembled === 'object' && !Array.isArray(reassembled)) {
        return reassembled;
      }
    }
    const raw = scriptProps.getProperty('CLASSIFICATION_FAILURES');
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch (_e) {
    return {};
  }
}

/**
 * Persists the per-file failure counts using SparkCore chunked state when available so payloads
 * beyond GAS's 9 KB per-property limit round-trip safely. Falls back to legacy trimming otherwise.
 */
function saveClassificationFailures(scriptProps, failures) {
  const ids = Object.keys(failures || {});
  if (ids.length === 0) {
    if (typeof SparkCore !== 'undefined' && typeof SparkCore.clearChunkedState === 'function') {
      SparkCore.clearChunkedState('CLASSIFICATION_FAILURES', { properties: scriptProps });
    } else {
      scriptProps.deleteProperty('CLASSIFICATION_FAILURES');
    }
    return;
  }
  if (typeof SparkCore !== 'undefined' && typeof SparkCore.writeChunkedState === 'function') {
    SparkCore.writeChunkedState('CLASSIFICATION_FAILURES', failures, { properties: scriptProps });
    return;
  }
  let kept = ids;
  let serialized = JSON.stringify(failures);
  while (serialized.length > 8500 && kept.length > 0) {
    kept = kept.slice(1);
    const trimmed = {};
    kept.forEach(id => { trimmed[id] = failures[id]; });
    serialized = JSON.stringify(trimmed);
  }
  scriptProps.setProperty('CLASSIFICATION_FAILURES', serialized);
}

/**
 * Opens the Rule 0 historical iterator, resuming from the saved DriveApp continuation token when present.
 * A stale or invalid token is discarded and the search starts again from the beginning.
 */
function openBackfillIterator(scriptProps, historicalQuery) {
  const token = scriptProps.getProperty('BACKFILL_CONTINUATION_TOKEN');
  if (token) {
    try {
      return DriveApp.continueFileIterator(token);
    } catch (e) {
      Logger.log('[BACKFILL] Saved continuation token rejected (' + e.toString() + '); restarting historical scan.');
      scriptProps.deleteProperty('BACKFILL_CONTINUATION_TOKEN');
    }
  }
  return DriveApp.searchFiles(historicalQuery);
}

/**
 * Persists the historical iterator position. Returns true while files remain. Once the corpus is
 * exhausted the token is cleared (the next scheduled run walks it again from the start, skipping indexed
 * files zero-token and retrying any that failed classification) and BACKFILL_LAST_COMPLETED is stamped.
 */
function saveBackfillCursor(scriptProps, files) {
  if (files.hasNext()) {
    scriptProps.setProperty('BACKFILL_CONTINUATION_TOKEN', files.getContinuationToken());
    return true;
  }
  scriptProps.deleteProperty('BACKFILL_CONTINUATION_TOKEN');
  scriptProps.setProperty('BACKFILL_LAST_COMPLETED', new Date().toISOString());
  Logger.log('[BACKFILL] Historical corpus walk finished; cursor cleared.');
  return false;
}

/**
 * Replaces any pending continuation trigger with one that fires after delayMs (default 1 minute).
 */
function scheduleBackfillContinuation(delayMs) {
  clearBackfillContinuationTriggers();
  ScriptApp.newTrigger('continueBackfillScan').timeBased().after(delayMs || 60 * 1000).create();
  Logger.log('[BACKFILL] Work remains; continuation scheduled in ' + Math.round((delayMs || 60 * 1000) / 1000) + 's.');
}

function clearBackfillContinuationTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'continueBackfillScan') {
      ScriptApp.deleteTrigger(t);
    }
  });
}

/**
 * Rule 2 authorship classes used to route a file: SOLE_AUTHOR may auto-index, CO_AUTHORED goes to
 * Review_Queue, NOT_AUTHOR is rejected.
 */
const AUTHORSHIP = { SOLE: 'SOLE_AUTHOR', CO_AUTHORED: 'CO_AUTHORED', NOT_AUTHOR: 'NOT_AUTHOR' };
const MAX_REVISION_PAGES = 10;

/**
 * Classifies Wryen's authorship of a Drive file from Drive v3 metadata and revision history.
 *   Non-owned: modifiedByMeTime, then lastModifyingUser, then Drive.Revisions.list must show a Wryen
 *     revision (CO_AUTHORED); otherwise NOT_AUTHOR.
 *   Owned: SOLE_AUTHOR only when no one else is the lastModifyingUser or on any revision; otherwise CO_AUTHORED.
 * When revision history is unavailable (Advanced Service off, no permission, API error), non-owned files
 * fall back to NOT_AUTHOR and owned files fall back to the legacy file.getEditors() check.
 * Returns { status, evidence }.
 */
function verifyAuthorship(file, config, isOwned) {
  const fileId = file.getId();
  const meta = getDriveAuthorshipMetadata(fileId);
  const isMe = function(user) { return isCurrentUserAuthor(user, config); };

  if (!isOwned) {
    if (meta && meta.modifiedByMeTime) {
      return { status: AUTHORSHIP.CO_AUTHORED, evidence: 'Wryen edit at ' + meta.modifiedByMeTime + ' (modifiedByMeTime)' };
    }
    if (meta && meta.lastModifyingUser && isMe(meta.lastModifyingUser)) {
      return { status: AUTHORSHIP.CO_AUTHORED, evidence: 'Wryen is lastModifyingUser' };
    }
    const revisionUsers = listRevisionAuthors(fileId);
    if (revisionUsers && revisionUsers.some(isMe)) {
      return { status: AUTHORSHIP.CO_AUTHORED, evidence: 'Wryen revision in Drive revision history' };
    }
    return {
      status: AUTHORSHIP.NOT_AUTHOR,
      evidence: revisionUsers ? 'no Wryen revisions in ' + revisionUsers.length + ' revision(s)' : 'revision history unavailable'
    };
  }

  if (meta && meta.lastModifyingUser && !isMe(meta.lastModifyingUser)) {
    return { status: AUTHORSHIP.CO_AUTHORED, evidence: 'last modified by another user' };
  }
  const revisionUsers = listRevisionAuthors(fileId);
  if (revisionUsers) {
    return revisionUsers.some(function(u) { return !isMe(u); })
      ? { status: AUTHORSHIP.CO_AUTHORED, evidence: 'revision by another user' }
      : { status: AUTHORSHIP.SOLE, evidence: 'all ' + revisionUsers.length + ' revision(s) by Wryen' };
  }
  let editorCount = 0;
  try {
    editorCount = file.getEditors().length;
  } catch (_e) {
    Logger.log('[WARN] file.getEditors() failed for ' + fileId + ': ' + ((_e && _e.message) || _e));
  }
  return editorCount === 0
    ? { status: AUTHORSHIP.SOLE, evidence: 'revision history unavailable; no editors' }
    : { status: AUTHORSHIP.CO_AUTHORED, evidence: 'revision history unavailable; ' + editorCount + ' editor(s)' };
}

/**
 * Drive v3 authorship fields for one file, or null when the Advanced Service is unavailable or the call fails.
 */
function getDriveAuthorshipMetadata(fileId) {
  if (typeof Drive === 'undefined' || !Drive.Files) return null;
  try {
    return Drive.Files.get(fileId, {
      supportsAllDrives: true,
      fields: 'id, modifiedTime, modifiedByMeTime, lastModifyingUser(me, emailAddress, displayName)'
    });
  } catch (e) {
    Logger.log('[AUTHORSHIP] Drive.Files.get unavailable for ' + fileId + ': ' + e.toString());
    return null;
  }
}

/**
 * lastModifyingUser of every revision (null where Drive omits it), or null when revision history is unavailable.
 * Reads at most MAX_REVISION_PAGES pages of 200.
 */
function listRevisionAuthors(fileId) {
  if (typeof Drive === 'undefined' || !Drive.Revisions) return null;
  try {
    const users = [];
    let pageToken = null;
    let pages = 0;
    do {
      const opts = {
        pageSize: 200,
        fields: 'nextPageToken, revisions(id, modifiedTime, lastModifyingUser(me, emailAddress, displayName))'
      };
      if (pageToken) opts.pageToken = pageToken;
      const res = Drive.Revisions.list(fileId, opts);
      ((res && res.revisions) || []).forEach(function(rev) { users.push(rev.lastModifyingUser || null); });
      pageToken = res ? res.nextPageToken : null;
      pages++;
    } while (pageToken && pages < MAX_REVISION_PAGES);
    if (pageToken) {
      // Truncated revision history: do not silently classify as SOLE_AUTHOR.
      users.push(null);
    }
    return users;
  } catch (e) {
    Logger.log('[AUTHORSHIP] Drive.Revisions.list unavailable for ' + fileId + ': ' + e.toString());
    return null;
  }
}

/**
 * True when a Drive user object is Wryen: me flag, primary email, or a configured display name
 * (only when Drive omits emailAddress).
 */
function isCurrentUserAuthor(user, config) {
  if (!user) return false;
  if (user.me === true) return true;
  const email = String((config && config.PRIMARY_USER_EMAIL) || DEFAULT_CONFIG.PRIMARY_USER_EMAIL).toLowerCase();
  if (user.emailAddress) {
    return String(user.emailAddress).toLowerCase() === email;
  }
  const names = ((config && config.AUTHOR_DISPLAY_NAMES) || DEFAULT_CONFIG.AUTHOR_DISPLAY_NAMES || [])
    .map(function(n) { return String(n).toLowerCase(); });
  return !!user.displayName && names.indexOf(String(user.displayName).toLowerCase()) !== -1;
}

/**
 * Zero-token check for self-referential style artifacts and calendar auto-replies by title prefix.
 */
function isExcludedTitlePrefix(title, prefixes) {
  const normalized = String(title || '').trim().toLowerCase();
  if (!normalized || !prefixes || prefixes.length === 0) return false;
  return prefixes.some(p => {
    const prefix = String(p || '').trim().toLowerCase();
    return prefix && normalized.indexOf(prefix) === 0;
  });
}

/**
 * Promotes human-approved rows from Review_Queue to Master Index and executes approved Taxonomy_Proposals merges
 */
function syncApprovedReviewsFromQueue() {
  const ss = SpreadsheetApp.openById(DEFAULT_CONFIG.SPREADSHEET_ID);
  const config = loadSystemConfig(ss);
  const reviewSheet = ss.getSheetByName(config.SHEETS.REVIEW_QUEUE);
  const masterSheet = ss.getSheetByName(config.SHEETS.MASTER_INDEX);

  if (reviewSheet && reviewSheet.getLastRow() > 1) {
    const data = reviewSheet.getDataRange().getValues();
    const masterRows = [];
    const evalRows = [];
    const indexedA1 = [];
    const rejectedA1 = [];

    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      const status = String(row[11] || '').trim().toUpperCase();
      if (status === 'APPROVED') {
        const title = row[0];
        const url = row[1];
        const fileId = row[2];
        const year = normalizeYearOrDateCell(row[3]) || String(new Date().getFullYear());
        const modality = String(row[12] || '').trim() || 'Doc';
        const classification = {
          audience: row[4],
          topic: row[5],
          style: row[6],
          tone: row[7],
          exemplaryQuote: row[8],
          strategicNotes: row[9]
        };

        const masterSource = modality === 'Comment' ? fileId : url;
        masterRows.push([
          title,
          year,
          classification.audience,
          classification.topic,
          classification.style,
          classification.tone,
          classification.exemplaryQuote,
          masterSource,
          classification.strategicNotes,
          modality
        ]);

        if (modality !== 'Email' && modality !== 'Comment') {
          try {
            const approvedFile = DriveApp.getFileById(fileId);
            const approvedOwner = approvedFile.getOwner() ? approvedFile.getOwner().getEmail() : '';
            // Never stamp metadata onto a co-authored file someone else owns (canTagFile enforces it).
            recordFileOwnership(approvedFile.getId(), approvedOwner.toLowerCase() === config.PRIMARY_USER_EMAIL.toLowerCase());
            tagAsHumanAuthored(approvedFile, {
              topic: classification.topic,
              style: classification.style,
              confidenceScore: Number(row[10] || 1)
            });
          } catch (_tagErr) {
            Logger.log('[WARN] tagAsHumanAuthored failed for ' + fileId + ': ' + ((_tagErr && _tagErr.message) || _tagErr));
          }
        }

        syncTaxonomy(ss, config, classification, title, year);
        indexedA1.push('L' + (i + 1));
        evalRows.push([new Date(), title, fileId, '', JSON.stringify(classification), 'HUMAN_APPROVED']);
      } else if (status === 'REJECTED') {
        rejectedA1.push('L' + (i + 1));
        evalRows.push([new Date(), row[0], row[2], '', JSON.stringify({ status: 'REJECTED' }), 'HUMAN_REJECTED']);
      }
    }

    if (masterRows.length > 0 && masterSheet) {
      appendRowsInBatch(masterSheet, masterRows);
    }
    if (indexedA1.length > 0) {
      reviewSheet.getRangeList(indexedA1).setValue('INDEXED');
    }
    if (rejectedA1.length > 0) {
      reviewSheet.getRangeList(rejectedA1).setValue('REJECTED_ARCHIVED');
    }
    if (evalRows.length > 0) {
      const evalSheet = ss.getSheetByName(config.SHEETS.EVALS_LOG);
      if (evalSheet) {
        appendRowsInBatch(evalSheet, evalRows);
      }
    }
  }

  applyApprovedTaxonomyMerges(ss, config);
}

/**
 * Executes 1-click taxonomy consolidations when rows in Taxonomy_Proposals are marked APPROVED
 */
function applyApprovedTaxonomyMerges(ss, config) {
  config = config || DEFAULT_CONFIG;
  const proposalsSheet = ss.getSheetByName(config.SHEETS.TAXONOMY_PROPOSALS);
  const masterSheet = ss.getSheetByName(config.SHEETS.MASTER_INDEX);
  if (!proposalsSheet || proposalsSheet.getLastRow() <= 1 || !masterSheet) return;

  const colMap = {
    [config.SHEETS.AUDIENCES]: 3, // Col C in Master Index (1-based)
    [config.SHEETS.TOPICS]: 4,    // Col D in Master Index
    [config.SHEETS.STYLES]: 5,    // Col E in Master Index
    [config.SHEETS.TONES]: 6      // Col F in Master Index
  };

  const propData = proposalsSheet.getDataRange().getValues();
  const consolidatedA1 = [];
  const pendingTaxAppends = {};

  for (let i = 1; i < propData.length; i++) {
    const category = String(propData[i][0] || '').trim();
    const canonicalTerm = String(propData[i][1] || '').trim();
    const termsToMergeRaw = String(propData[i][2] || '').trim();
    const status = String(propData[i][3] || '').trim().toUpperCase();

    if (status !== 'APPROVED' || !canonicalTerm || !termsToMergeRaw || !colMap[category]) {
      continue;
    }

    const mergeSet = new Set(
      termsToMergeRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    );
    const masterCol = colMap[category];

    // 1. Rewrite matching cells in Master Index
    if (masterSheet.getLastRow() > 2) {
      const range = masterSheet.getRange(3, masterCol, masterSheet.getLastRow() - 2, 1);
      const vals = range.getValues();
      let changed = false;
      for (let r = 0; r < vals.length; r++) {
        const curr = String(vals[r][0] || '').trim().toLowerCase();
        if (mergeSet.has(curr) && vals[r][0] !== canonicalTerm) {
          vals[r][0] = canonicalTerm;
          changed = true;
        }
      }
      if (changed) range.setValues(vals);
    }

    // 2. Ensure canonicalTerm exists in the category tab and remove merged synonym rows
    const taxSheet = ss.getSheetByName(category);
    if (taxSheet && taxSheet.getLastRow() > 1) {
      const taxRows = taxSheet.getDataRange().getValues();
      let canonicalExists = false;
      for (let r = taxRows.length - 1; r >= 1; r--) {
        const term = String(taxRows[r][0] || '').trim();
        const termLower = term.toLowerCase();
        if (termLower === canonicalTerm.toLowerCase()) {
          canonicalExists = true;
        } else if (mergeSet.has(termLower)) {
          taxSheet.deleteRow(r + 1);
        }
      }
      if (!canonicalExists) {
        if (!pendingTaxAppends[category]) {
          pendingTaxAppends[category] = { sheet: taxSheet, rows: [], queuedTerms: new Set() };
        }
        const canonicalLower = canonicalTerm.toLowerCase();
        if (!pendingTaxAppends[category].queuedTerms.has(canonicalLower)) {
          pendingTaxAppends[category].queuedTerms.add(canonicalLower);
          if (category === config.SHEETS.AUDIENCES) {
            pendingTaxAppends[category].rows.push([canonicalTerm, 'Consolidated canonical audience category.', 'Merged via Taxonomy_Proposals']);
          } else {
            pendingTaxAppends[category].rows.push([canonicalTerm, 'Consolidated canonical taxonomy term.']);
          }
        }
      }
    }

    consolidatedA1.push('D' + (i + 1));
  }

  Object.keys(pendingTaxAppends).forEach(category => {
    const entry = pendingTaxAppends[category];
    if (entry.rows.length > 0) {
      appendRowsInBatch(entry.sheet, entry.rows);
    }
  });
  if (consolidatedA1.length > 0) {
    proposalsSheet.getRangeList(consolidatedA1).setValue('CONSOLIDATED');
  }
}

/**
 * Remediates legacy spreadsheet data findings:
 * 1. Normalizes float years ('2020.0') and Excel serial dates ('46241.0') in Master Index & Rejected Files.
 * 2. Deduplicates rows in Master Index sharing the same Google Drive File ID.
 * 3. Backfills missing Description cells on Audiences, Topics, Styles, and Tones tabs.
 */
function remediateStyleIndexSheet(ss, config) {
  ss = ss || SpreadsheetApp.openById(DEFAULT_CONFIG.SPREADSHEET_ID);
  config = config || loadSystemConfig(ss);

  // 1. Clean Master Index dates & deduplicate by modality-aware ID (Drive ID, gmail:<id>, comment:...)
  const masterSheet = ss.getSheetByName(config.SHEETS.MASTER_INDEX);
  if (masterSheet && masterSheet.getLastRow() > 2) {
    if (typeof SparkCore !== "undefined" && SparkCore.normalizeDateColumn) {
      SparkCore.normalizeDateColumn(masterSheet, 2, { startRow: 3, fullDate: false });
    } else {
      const rows = masterSheet.getDataRange().getValues();
      const yearVals = [];
      let yearsChanged = false;
      for (let i = 2; i < rows.length; i++) {
        const rawYear = rows[i][1];
        const cleanYear = normalizeYearOrDateCell(rawYear);
        yearVals.push([cleanYear]);
        if (cleanYear !== String(rawYear)) yearsChanged = true;
      }
      if (yearsChanged && yearVals.length > 0) {
        masterSheet.getRange(3, 2, yearVals.length, 1).setValues(yearVals);
      }
    }

    const rows = masterSheet.getDataRange().getValues();
    const seenIds = new Set();
    const duplicateRowIndices = [];
    for (let i = 2; i < rows.length; i++) {
      const idKey = normalizeCorpusEntryId(rows[i][7]);
      if (idKey) {
        if (seenIds.has(idKey)) {
          duplicateRowIndices.push(i + 1);
        } else {
          seenIds.add(idKey);
        }
      }
    }
    for (let d = duplicateRowIndices.length - 1; d >= 0; d--) {
      masterSheet.deleteRow(duplicateRowIndices[d]);
    }
  }

  // 2. Clean Rejected Files Excel serial dates
  const rejectedSheet = ss.getSheetByName(config.SHEETS.REJECTED_LOG);
  if (rejectedSheet && rejectedSheet.getLastRow() > 1) {
    if (typeof SparkCore !== "undefined" && SparkCore.normalizeDateColumn) {
      SparkCore.normalizeDateColumn(rejectedSheet, 2, { startRow: 2, fullDate: true });
    } else {
      const dateRange = rejectedSheet.getRange(2, 2, rejectedSheet.getLastRow() - 1, 1);
      const dateVals = dateRange.getValues();
      let changed = false;
      for (let i = 0; i < dateVals.length; i++) {
        const cleaned = normalizeYearOrDateCell(dateVals[i][0], true);
        if (cleaned !== String(dateVals[i][0])) {
          dateVals[i][0] = cleaned;
          changed = true;
        }
      }
      if (changed) dateRange.setValues(dateVals);
    }
  }

  // 3. Backfill missing descriptions in Audiences, Topics, Styles, and Tones
  const taxDefaults = [
    { name: config.SHEETS.AUDIENCES, desc: 'Target reader group for Wryen-authored documents.', isAudience: true },
    { name: config.SHEETS.TOPICS, desc: 'Primary subject domain in the Writing Style Reference Index.', isAudience: false },
    { name: config.SHEETS.STYLES, desc: 'Structural and compositional writing style pattern.', isAudience: false },
    { name: config.SHEETS.TONES, desc: 'Emotional and attitudinal register marker.', isAudience: false }
  ];

  taxDefaults.forEach(t => {
    const sheet = ss.getSheetByName(t.name);
    if (!sheet || sheet.getLastRow() <= 1) return;
    const width = t.isAudience ? 3 : 2;
    const range = sheet.getRange(2, 1, sheet.getLastRow() - 1, width);
    const vals = range.getValues();
    let updated = false;
    for (let i = 0; i < vals.length; i++) {
      const term = String(vals[i][0] || '').trim();
      const desc = String(vals[i][1] || '').trim();
      if (term && !desc) {
        vals[i][1] = `${t.desc} (${term})`;
        if (t.isAudience && !String(vals[i][2] || '').trim()) {
          vals[i][2] = 'Indexed in Master Index';
        }
        updated = true;
      }
    }
    if (updated) range.setValues(vals);
  });

  Logger.log('Completed remediateStyleIndexSheet data hygiene pass.');
}

/**
 * Converts float years ('2020.0') or Excel serial dates ('46241.0') into clean strings.
 * Delegates to SparkCore.SheetKit.normalizeYearOrDateCell.
 */
function normalizeYearOrDateCell(val, fullDate) {
  if (typeof SparkCore !== "undefined" && SparkCore.normalizeYearOrDateCell) {
    return SparkCore.normalizeYearOrDateCell(val, fullDate);
  }
  if (val instanceof Date) {
    return Utilities.formatDate(val, 'UTC', fullDate ? 'yyyy-MM-dd' : 'yyyy');
  }
  const str = String(val || '').trim();
  if (!str) return '';
  if (/^(19|20)\d{2}(\.0+)?$/.test(str)) return str.substring(0, 4);
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const serial = parseFloat(str);
    if (serial >= 40000 && serial <= 55000) {
      const utcDays = Math.floor(serial - 25569);
      const d = new Date(utcDays * 86400 * 1000);
      return Utilities.formatDate(d, 'UTC', fullDate ? 'yyyy-MM-dd' : 'yyyy');
    }
  }
  return str;
}

/**
 * Batch row appender. Target cells are formatted as plain text ('@') before values are written so
 * IDs, years ('2025'), and leading '=', '+', '-' never get coerced into numbers, dates, or formulas.
 * Delegates to SparkCore.SheetKit.batchAppendRows.
 */
function appendRowsInBatch(sheet, rows) {
  if (!sheet || !rows || rows.length === 0) return;
  if (typeof SparkCore !== "undefined" && SparkCore.SheetKit && SparkCore.SheetKit.batchAppendRows) {
    return SparkCore.SheetKit.batchAppendRows(sheet, rows, undefined, { numberFormat: '@' });
  }
  if (typeof SparkCore !== "undefined" && SparkCore.batchAppendRows) {
    return SparkCore.batchAppendRows(sheet, rows, undefined, { numberFormat: '@' });
  }
  const sanitize = typeof SparkCore !== "undefined" && SparkCore.SheetKit && SparkCore.SheetKit.sanitizeCellValue
    ? SparkCore.SheetKit.sanitizeCellValue
    : (typeof SparkCore !== "undefined" && SparkCore.sanitizeCellValue ? SparkCore.sanitizeCellValue : null);
  const sanitizedRows = sanitize
    ? rows.map(row => row.map(cell => (typeof cell === 'string' ? sanitize(cell) : cell)))
    : rows;
  const lastRow = sheet.getLastRow();
  const numCols = sanitizedRows[0].length;
  const range = sheet.getRange(lastRow + 1, 1, sanitizedRows.length, numCols);
  range.setNumberFormat('@');
  range.setValues(sanitizedRows);
}

/**
 * Extracts all processed Google Drive File IDs from URLs or raw ID cells across Master, Review_Queue, and Rejected tabs.
 * Delegates to SparkCore.SheetKit.getIndexedFileIds.
 */
function normalizeCorpusEntryId(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return '';
  const gmailUrlMatch = raw.match(/mail\.google\.com\/.*#all\/([-\w]+)/i);
  if (gmailUrlMatch) return 'gmail:' + gmailUrlMatch[1];
  if (raw.indexOf('gmail:') === 0 || raw.indexOf('comment:') === 0) return raw;
  const match = raw.match(/[-\w]{25,}/);
  return match ? match[0] : raw;
}

function getIndexedFileIds(ss, config) {
  config = config || DEFAULT_CONFIG;
  const map = [
    { name: config.SHEETS.MASTER_INDEX, col: 8 },
    { name: config.SHEETS.REVIEW_QUEUE, col: 3 },
    { name: config.SHEETS.REJECTED_LOG, col: 10 }
  ];
  const ids = new Set();
  map.forEach(item => {
    const sheet = ss.getSheetByName(item.name);
    if (sheet && sheet.getLastRow() > 1) {
      const vals = sheet.getRange(2, item.col, sheet.getLastRow() - 1, 1).getValues();
      vals.forEach(r => {
        const idKey = normalizeCorpusEntryId(r[0]);
        if (idKey) ids.add(idKey);
      });
    }
  });
  return ids;
}

/**
 * Maps a Drive file MIME type to its Master Index / Review_Queue Modality value.
 */
function getFileModality(file) {
  const mime = (file && typeof file.getMimeType === 'function') ? file.getMimeType() : '';
  if (mime === (typeof MimeType !== 'undefined' && MimeType.GOOGLE_SLIDES) || mime === 'application/vnd.google-apps.presentation') {
    return 'Slides';
  }
  return 'Doc';
}

/**
 * Strips quoted reply chains, inline `>` quotes, forwarded blocks, `-- ` signatures,
 * and mobile footers from a sent email body before MIN_WORD_COUNT and Gemini classification.
 */
function stripEmailBody(rawText) {
  if (!rawText) return '';
  let text = String(rawText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // 1. Truncate at forwarded message or original message headers
  const blockMarkers = [
    /^[ \t]*-{5,}\s*Forwarded message\s*-{5,}.*$/im,
    /^[ \t]*-{5,}\s*Original Message\s*-{5,}.*$/im,
    /^[ \t]*Begin forwarded message:\s*$/im
  ];
  for (let i = 0; i < blockMarkers.length; i++) {
    const m = blockMarkers[i].exec(text);
    if (m) text = text.slice(0, m.index);
  }

  // 2. Truncate at reply-chain header ("On <date/person> wrote:", including wrapped 2-line form)
  // Require ',', '@', or a 4-digit year so ordinary prose ("On Tuesday she wrote:") is preserved.
  const replyMatch = /^[ \t]*On\b(?=[\s\S]{0,200}(?:,|@|\b\d{4}\b))[\s\S]{0,200}?\bwrote:\s*$/m.exec(text);
  if (replyMatch) {
    text = text.slice(0, replyMatch.index);
  }

  // 3. Truncate at standard signature delimiter ("-- " or "--" alone on a line)
  const sigMatch = /^[ \t]*--[ \t]*$/m.exec(text);
  if (sigMatch) {
    text = text.slice(0, sigMatch.index);
  }

  // 4. Filter inline '>' quoted lines and mobile footers
  const mobileFooterRe = /^[ \t]*(Sent from my (iPhone|iPad|iPod|Android|Galaxy|Pixel|BlackBerry|Mobile)|Sent from Mail for Windows|Sent from Outlook for (iOS|Android)|Get Outlook for (iOS|Android|Mac|Windows)|Sent via [^\n]+)[.\s]*$/i;
  const lines = text.split('\n').filter(line => {
    if (/^[ \t]*>/.test(line)) return false;
    if (mobileFooterRe.test(line)) return false;
    return true;
  });

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Extracts a header value (case-insensitive) from a Gmail API message resource.
 */
function getGmailHeader(message, name) {
  const headers = (message && message.payload && message.payload.headers) || [];
  const target = String(name || '').toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    if (String(headers[i].name || '').toLowerCase() === target) {
      return String(headers[i].value || '');
    }
  }
  return '';
}

/**
 * Decodes a base64url string from Gmail API message payload parts into UTF-8 text.
 */
function decodeBase64Url(data) {
  if (!data) return '';
  if (typeof Utilities !== 'undefined' && Utilities.base64DecodeWebSafe) {
    const bytes = Utilities.base64DecodeWebSafe(data);
    return Utilities.newBlob(bytes).getDataAsString();
  }
  return String(data);
}

/**
 * Walks a Gmail message payload recursively to extract plain text (falling back to stripped HTML).
 */
function extractPlainTextFromGmailMessage(message) {
  if (!message || !message.payload) return '';
  const plainParts = [];
  const htmlParts = [];

  const walk = (part) => {
    if (!part) return;
    const mime = String(part.mimeType || '').toLowerCase();
    if (mime === 'text/plain' && part.body && part.body.data) {
      plainParts.push(decodeBase64Url(part.body.data));
    } else if (mime === 'text/html' && part.body && part.body.data) {
      htmlParts.push(decodeBase64Url(part.body.data));
    }
    if (Array.isArray(part.parts)) {
      part.parts.forEach(walk);
    }
  };

  walk(message.payload);
  if (plainParts.length > 0) return plainParts.join('\n\n');
  if (htmlParts.length > 0) {
    return htmlParts.join('\n\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  return String(message.snippet || '');
}

/**
 * Shared evaluation and routing helper for non-file text entries (Email, Comment/Reply).
 * Enforces MIN_WORD_COUNT, calls Gemini, and routes into masterRows, queueRows, or rejectedRows.
 */
function evaluateAndRouteTextEntry(ss, config, entry, out) {
  const text = String(entry.text || '').substring(0, config.MAX_TEXT_LENGTH || 8000);
  const wordCount = countWords(text);
  const sourceCol = entry.masterSource || entry.url;
  const rejectedSource = entry.rejectedSource || entry.url;

  if (wordCount < config.MIN_WORD_COUNT) {
    out.rejectedRows.push([
      entry.title, entry.todayStr, 'Wryen Meek (' + config.PRIMARY_USER_EMAIL + ')',
      'Below Minimum Length / Non-Substantive', 'Self',
      'Working Notes / Short Fragment', 'Short Fragment (< ' + config.MIN_WORD_COUNT + ' words)',
      'Informal & Concise',
      entry.shortReasonPrefix + ' word count (' + wordCount + ' words) below ' + config.MIN_WORD_COUNT + '-word threshold; fails Rule 3.',
      rejectedSource, 'Excluded [Modality:' + entry.modality + ']'
    ]);
    return;
  }

  out.evaluated++;
  let classification;
  try {
    classification = classifySampleWithGemini(text, entry.title, config, entry.budget);
  } catch (err) {
    const kind = typeof classifyGeminiFailure === 'function' ? classifyGeminiFailure(err && err.message ? err.message : String(err)) : 'unknown';
    Logger.log('[WARN] evaluateAndRouteTextEntry skipped "' + entry.title + '" (' + kind + '): ' + String(err && err.message ? err.message : err));
    if (kind === 'auth' || kind === 'quota' || kind === 'transient') {
      out.haltReason = (kind !== 'auth' && entry.budget && entry.budget.isTimeExpiring()) ? 'budget' : kind;
    }
    return;
  }
  if (classification.isAiGenerated) {
    out.rejectedRows.push([
      entry.title, entry.todayStr, 'Gemini / GenAI Agent', 'AI-Generated / GenAI Artifact',
      classification.audience, classification.topic, classification.style, classification.tone,
      classification.rejectionReason || 'Identified as GenAI-generated or automated output; fails Rule 1.',
      rejectedSource, 'Excluded [Modality:' + entry.modality + ']'
    ]);
    return;
  }

  const isHighConfidence = classification.confidenceScore >= config.CONFIDENCE_THRESHOLD && !classification.hasAmbiguity;
  if (isHighConfidence) {
    out.masterRows.push([
      entry.title, entry.docYear, classification.audience, classification.topic,
      classification.style, classification.tone, classification.exemplaryQuote,
      sourceCol, classification.strategicNotes, entry.modality
    ]);
    syncTaxonomy(ss, config, classification, entry.title, entry.docYear);
    logEvalRecord(ss, config, { getName: () => entry.title, getId: () => entry.dedupKey }, classification, entry.autoAction);
  } else {
    out.queueRows.push([
      entry.title, entry.url, entry.dedupKey, entry.docYear,
      classification.audience, classification.topic, classification.style,
      classification.tone, classification.exemplaryQuote, classification.strategicNotes,
      classification.confidenceScore, 'PENDING_REVIEW', entry.modality
    ]);
    logEvalRecord(ss, config, { getName: () => entry.title, getId: () => entry.dedupKey }, classification, entry.queueAction);
  }
}

/**
 * Scans Gmail `in:sent` messages, strips reply chains/signatures/footers BEFORE MIN_WORD_COUNT,
 * deduplicates using `gmail:<messageId>`, and routes entries with Modality = 'Email'.
 */
function scanSentEmails(ss, config, existingIds, options) {
  if (typeof Gmail === 'undefined' || !Gmail.Users || !Gmail.Users.Messages) {
    return { scanned: 0, evaluated: 0, masterRows: [], queueRows: [], rejectedRows: [] };
  }
  const opts = options || {};
  const maxMessages = opts.maxMessages || config.BATCH_SIZE || 10;
  const todayStr = opts.todayStr || Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const budget = opts.budget || null;

  const out = { scanned: 0, evaluated: 0, masterRows: [], queueRows: [], rejectedRows: [] };

  let pageToken = null;
  do {
    if (budget && budget.isTimeExpiring()) break;
    const listParams = {
      q: 'in:sent',
      maxResults: maxMessages,
      fields: 'messages(id, threadId), nextPageToken'
    };
    if (pageToken) listParams.pageToken = pageToken;
    const listRes = Gmail.Users.Messages.list('me', listParams);
    const messages = (listRes && listRes.messages) || [];
    pageToken = (listRes && listRes.nextPageToken) || null;

    for (let i = 0; i < messages.length && out.scanned < maxMessages; i++) {
      if (budget && budget.isTimeExpiring()) break;
      const msgId = messages[i].id;
      const dedupKey = 'gmail:' + msgId;
      if (!msgId || existingIds.has(dedupKey)) continue;
      existingIds.add(dedupKey);
      out.scanned++;

      const fullMsg = Gmail.Users.Messages.get('me', msgId, { format: 'full' });
      const subject = getGmailHeader(fullMsg, 'Subject') || '(No Subject)';
      const rawDate = getGmailHeader(fullMsg, 'Date');
      const msgDate = rawDate ? new Date(rawDate) : new Date();
      const docYear = isNaN(msgDate.getTime())
        ? String(new Date().getFullYear())
        : Utilities.formatDate(msgDate, Session.getScriptTimeZone(), 'yyyy');
      const msgUrl = 'https://mail.google.com/mail/u/0/#all/' + msgId;

      if (isExcludedTitlePrefix(subject, config.EXCLUDED_TITLE_PREFIXES)) {
        out.rejectedRows.push([
          subject, todayStr, 'Wryen Meek / Automated System', 'Zero-Token Gatekeeper Filter',
          'Self & Operations', 'Self-Referential Style Artifact / Calendar Auto-Reply',
          'Structured Reference / Template', 'Functional & Objective',
          'Excluded by title prefix (calendar auto-reply or self-referential artifact).',
          msgUrl, 'Excluded [Modality:Email]'
        ]);
        continue;
      }

      const strippedBody = stripEmailBody(extractPlainTextFromGmailMessage(fullMsg));
      const prevEvaluated = out.evaluated;
      evaluateAndRouteTextEntry(ss, config, {
        title: subject,
        url: msgUrl,
        dedupKey,
        docYear,
        modality: 'Email',
        text: strippedBody,
        todayStr,
        budget,
        shortReasonPrefix: 'Post-strip',
        autoAction: 'AUTO_INDEXED_EMAIL',
        queueAction: 'QUEUED_EMAIL'
      }, out);
      if (out.haltReason) break;
      if (out.evaluated > prevEvaluated && (!budget || !budget.isTimeExpiring())) {
        Utilities.sleep(config.RATE_LIMIT_DELAY_MS || 12500);
      }
    }
  } while (pageToken && out.scanned < maxMessages && !out.haltReason);

  return out;
}

/**
 * Ingests Wryen-authored Drive comments and replies for one file using Drive.Comments.get / Drive.Replies.get.
 * Skips empty resolve/reopen actions and deduplicates using `comment:<fileId>:<commentId>[:<replyId>]`.
 */
function scanDriveCommentsForFile(ss, file, config, existingIds, options) {
  if (typeof Drive === 'undefined' || !Drive.Comments || !Drive.Comments.list) {
    return { scanned: 0, evaluated: 0, masterRows: [], queueRows: [], rejectedRows: [] };
  }
  const opts = options || {};
  const maxEntries = opts.maxEntries !== undefined ? opts.maxEntries : (config.BATCH_SIZE || 10);
  const todayStr = opts.todayStr || Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const budget = opts.budget || null;
  const fileId = file.getId();
  const fileName = file.getName();
  const fileUrl = file.getUrl();

  const out = { scanned: 0, evaluated: 0, masterRows: [], queueRows: [], rejectedRows: [] };
  if (maxEntries <= 0) return out;

  const res = Drive.Comments.list(fileId, {
    pageSize: 100,
    includeDeleted: false,
    fields: 'comments(id, content, deleted, author(me, emailAddress, displayName), createdTime, replies(id, action, content, deleted, author(me, emailAddress, displayName), createdTime))'
  });
  const comments = (res && res.comments) || [];

  const handleEntry = (entryId, entryType, rawContent, author, createdTime) => {
    if (out.evaluated >= maxEntries || out.haltReason || (budget && budget.isTimeExpiring())) return;
    if (!isCurrentUserAuthor(author, config)) return;
    const text = String(rawContent || '').trim();
    if (!text || existingIds.has(entryId)) return;
    existingIds.add(entryId);
    out.scanned++;

    const createdDate = createdTime ? new Date(createdTime) : new Date();
    const docYear = isNaN(createdDate.getTime())
      ? String(new Date().getFullYear())
      : Utilities.formatDate(createdDate, Session.getScriptTimeZone(), 'yyyy');

    const prevEvaluated = out.evaluated;
    evaluateAndRouteTextEntry(ss, config, {
      title: fileName + ' [' + entryType + ']',
      url: fileUrl,
      masterSource: entryId,
      rejectedSource: entryId,
      dedupKey: entryId,
      docYear,
      modality: 'Comment',
      text,
      todayStr,
      budget,
      shortReasonPrefix: entryType,
      autoAction: 'AUTO_INDEXED_COMMENT',
      queueAction: 'QUEUED_COMMENT'
    }, out);
    if (!out.haltReason && out.evaluated > prevEvaluated && (!budget || !budget.isTimeExpiring())) {
      Utilities.sleep(config.RATE_LIMIT_DELAY_MS || 12500);
    }
  };

  const shouldPreSkipCommentItem = (item) => {
    if (item.author !== undefined && !isCurrentUserAuthor(item.author, config)) return true;
    return (item.action || item.content !== undefined) && !String(item.content || '').trim();
  };

  for (let i = 0; i < comments.length && out.evaluated < maxEntries && !out.haltReason; i++) {
    let comment = comments[i];
    if (!comment || comment.deleted) continue;
    const commentKey = 'comment:' + fileId + ':' + comment.id;
    if (!shouldPreSkipCommentItem(comment) && comment.id && !existingIds.has(commentKey) && typeof Drive.Comments.get === 'function') {
      try {
        const fetched = Drive.Comments.get(fileId, comment.id, {
          fields: 'id, content, deleted, author(me, emailAddress, displayName), createdTime, replies(id, action, content, deleted, author(me, emailAddress, displayName), createdTime)'
        });
        if (fetched) comment = fetched;
      } catch (e) {
        Logger.log('[COMMENTS] Drive.Comments.get failed for ' + fileId + '/' + comment.id + ': ' + e.toString());
      }
    }
    if (comment.deleted) continue;
    handleEntry(commentKey, 'Comment', comment.content, comment.author, comment.createdTime);
    if (out.evaluated >= maxEntries || out.haltReason) break;

    const replies = Array.isArray(comment.replies) ? comment.replies : [];
    for (let r = 0; r < replies.length && out.evaluated < maxEntries && !out.haltReason; r++) {
      let reply = replies[r];
      if (!reply || reply.deleted) continue;
      // Pre-filter non-user authors and empty content/resolve/reopen actions when present on list() output.
      if (shouldPreSkipCommentItem(reply)) continue;
      const replyKey = 'comment:' + fileId + ':' + comment.id + ':' + reply.id;
      if (reply.id && !existingIds.has(replyKey) && Drive.Replies && typeof Drive.Replies.get === 'function') {
        try {
          const fetchedReply = Drive.Replies.get(fileId, comment.id, reply.id, {
            fields: 'id, action, content, deleted, author(me, emailAddress, displayName), createdTime'
          });
          if (fetchedReply) reply = fetchedReply;
        } catch (e) {
          Logger.log('[COMMENTS] Drive.Replies.get failed for ' + fileId + '/' + comment.id + '/' + reply.id + ': ' + e.toString());
        }
      }
      if (reply.deleted) continue;
      const replyContent = String(reply.content || '').trim();
      if (!replyContent) continue;
      handleEntry(replyKey, 'Reply', replyContent, reply.author, reply.createdTime);
    }
  }

  return out;
}

/**
 * Returns the primary parent folder ID of a Drive file.
 * Delegates to SparkCore.DriveUtils.getPrimaryParentId.
 */
function getPrimaryParentId(file) {
  if (typeof SparkCore !== "undefined" && SparkCore.getPrimaryParentId) {
    return SparkCore.getPrimaryParentId(file);
  }
  const parents = file.getParents();
  return parents.hasNext() ? parents.next().getId() : 'root';
}

/**
 * Pre-filter check for excluded parent folder IDs.
 * Delegates to SparkCore.DriveUtils.isFolderExcluded.
 */
function isFolderExcluded(file, excludedFolderIds) {
  if (typeof SparkCore !== "undefined" && SparkCore.isFolderExcluded) {
    return SparkCore.isFolderExcluded(file, excludedFolderIds);
  }
  if (!excludedFolderIds || excludedFolderIds.length === 0) return false;
  const parents = file.getParents();
  while (parents.hasNext()) {
    const parent = parents.next();
    if (excludedFolderIds.indexOf(parent.getId()) !== -1) return true;
  }
  return false;
}

/**
 * Pre-filter check for folder IDs excluded only for files created on or after a YYYY-MM-DD UTC cutoff.
 */
function isFolderExcludedByCutoff(parentId, file, cutoffs) {
  if (!parentId || !cutoffs || !cutoffs[parentId]) return false;
  const cutoffStr = String(cutoffs[parentId]).trim();
  if (!cutoffStr) return false;
  try {
    const created = file && typeof file.getDateCreated === 'function' ? file.getDateCreated() : null;
    if (!created) return false;
    const createdDate = created instanceof Date ? created : new Date(created);
    if (isNaN(createdDate.getTime())) return false;
    const cutoffDate = new Date(cutoffStr + 'T00:00:00Z');
    if (isNaN(cutoffDate.getTime())) return false;
    return createdDate.getTime() >= cutoffDate.getTime();
  } catch (_e) {
    return false;
  }
}

/**
 * Pre-filter check for excluded title keywords.
 * Delegates to SparkCore.DriveUtils.isTitleExcluded.
 */
function isTitleExcluded(title, keywords) {
  if (typeof SparkCore !== "undefined" && SparkCore.isTitleExcluded) {
    return SparkCore.isTitleExcluded(title, keywords);
  }
  if (!keywords || keywords.length === 0) return false;
  const lower = title.toLowerCase();
  return keywords.some(k => lower.includes(k));
}

/**
 * Extracts raw prose from Google Docs (all tabs), Slides (shapes, tables, speaker notes),
 * or plain text/markdown files up to character limit
 */
function extractFileText(file, maxLength) {
  try {
    const mime = file.getMimeType();
    let text = '';
    if (mime === MimeType.GOOGLE_DOCS || mime === 'application/vnd.google-apps.document') {
      text = extractDocText(DocumentApp.openById(file.getId()));
    } else if (mime === MimeType.GOOGLE_SLIDES || mime === 'application/vnd.google-apps.presentation') {
      text = extractSlidesText(SlidesApp.openById(file.getId()));
    } else {
      text = file.getBlob().getDataAsString();
    }
    return text.substring(0, maxLength || 8000);
  } catch (err) {
    Logger.log('Error extracting text for ' + file.getName() + ': ' + err.toString());
    return '';
  }
}

/**
 * Joins the body text of every document tab (child tabs included, depth-first).
 * Falls back to getBody().getText() when the tabs API is unavailable or every tab is empty.
 */
function extractDocText(doc) {
  if (typeof doc.getTabs === 'function') {
    const tabBlocks = [];
    const collectTabs = (tabs) => {
      (tabs || []).forEach(tab => {
        const docTab = tab.asDocumentTab();
        if (docTab) {
          const txt = docTab.getBody().getText().trim();
          if (txt) tabBlocks.push(txt);
        }
        if (typeof tab.getChildTabs === 'function') collectTabs(tab.getChildTabs());
      });
    };
    collectTabs(doc.getTabs());
    if (tabBlocks.length > 0) return tabBlocks.join('\n\n');
  }
  return doc.getBody().getText();
}

/**
 * Extracts per-slide text from shapes and table cells, plus speaker notes as `[Speaker Notes]: ...`.
 */
function extractSlidesText(pres) {
  const blocks = [];
  pres.getSlides().forEach((slide, idx) => {
    const slideLines = [];
    slide.getPageElements().forEach(el => {
      const type = el.getPageElementType();
      if (type === SlidesApp.PageElementType.SHAPE) {
        const txt = el.asShape().getText().asString().trim();
        if (txt) slideLines.push(txt);
      } else if (type === SlidesApp.PageElementType.TABLE) {
        const table = el.asTable();
        for (let r = 0; r < table.getNumRows(); r++) {
          const rowCells = [];
          for (let c = 0; c < table.getNumColumns(); c++) {
            const cellTxt = table.getCell(r, c).getText().asString().trim();
            if (cellTxt) rowCells.push(cellTxt);
          }
          if (rowCells.length > 0) slideLines.push(rowCells.join(' | '));
        }
      }
    });
    const notesShape = slide.getNotesPage().getSpeakerNotesShape();
    const notesTxt = notesShape ? notesShape.getText().asString().trim() : '';
    if (slideLines.length > 0 || notesTxt) {
      let block = '[Slide ' + (idx + 1) + ']\n' + slideLines.join('\n');
      if (notesTxt) block += '\n[Speaker Notes]: ' + notesTxt;
      blocks.push(block);
    }
  });
  return blocks.join('\n\n');
}

/**
 * Counts words in extracted text
 */
function countWords(text) {
  if (!text || text.trim().length === 0) return 0;
  return text.trim().split(/\s+/).length;
}

/**
 * Per-folder auto-discovery rule: excludes a non-root parent folder only when that specific folder reaches >= 3 rejections
 */
function autoDiscoverExclusion(ss, parentId, pendingRejectedRows) {
  if (!parentId || parentId === 'root') return;
  try {
    const rootId = DriveApp.getRootFolder().getId();
    if (parentId === rootId) return;
  } catch (e) {
    Logger.log('[WARN] Could not resolve Drive root folder ID: ' + ((e && e.message) || e));
  }

  const marker = '[FolderID:' + parentId + ']';
  let folderRejectionCount = 0;

  (pendingRejectedRows || []).forEach(r => {
    if (String(r[10] || '').includes(marker)) folderRejectionCount++;
  });

  const rejectedSheet = ss.getSheetByName(DEFAULT_CONFIG.SHEETS.REJECTED_LOG);
  if (rejectedSheet && rejectedSheet.getLastRow() > 1) {
    const notesVals = rejectedSheet.getRange(2, 11, rejectedSheet.getLastRow() - 1, 1).getValues();
    for (let i = 0; i < notesVals.length; i++) {
      if (String(notesVals[i][0] || '').includes(marker)) {
        folderRejectionCount++;
      }
    }
  }

  if (folderRejectionCount >= 3) {
    const configSheet = ss.getSheetByName(DEFAULT_CONFIG.SHEETS.SYSTEM_CONFIG);
    if (!configSheet) return;
    const cfgRows = configSheet.getDataRange().getValues();
    for (let r = 1; r < cfgRows.length; r++) {
      if (cfgRows[r][0] === 'EXCLUDED_FOLDER_IDS') {
        const existing = String(cfgRows[r][1] || '').trim();
        const list = existing ? existing.split(',').map(s => s.trim()).filter(Boolean) : [];
        if (!list.includes(parentId)) {
          list.push(parentId);
          configSheet.getRange(r + 1, 2).setValue(list.join(','));
          Logger.log('Auto-discovered and excluded parent folder ID (' + folderRejectionCount + ' rejections): ' + parentId);
        }
        break;
      }
    }
  }
}

/**
 * Structural classification via Gemini API with Structured JSON Schema output (including Rule 1 GenAI check)
 */
function classifySampleWithGemini(textContent, documentTitle, config, budget) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) throw new Error('GEMINI_API_KEY script property missing');

  const systemInstruction =
    "You are an expert editorial taxonomist curating Wryen Meek's human-authored Writing Style & Tone Reference Index. " +
    "First, apply Rule 1 strictly: determine if the text is an AI-generated artifact (e.g., Gemini Deep Research whitepaper, LLM-generated system spec, automated transcript, " +
    "AI-drafted legal or regulatory filing, statutory/regulatory cross-reference table, witness statement cover sheet, or structured strategy/remediation memo). " +
    "Pay special attention to third-person references to Wryen (e.g., 'Mr. Meek', 'Geoffrey Wryen Meek') and heavily templated Markdown tables/checklists, which strongly indicate AI-drafted content — set isAiGenerated=true for these. " +
    "When human authorship is uncertain or the text appears AI-assisted, err conservatively: set hasAmbiguity=true and confidenceScore < 0.85 so it routes to Review_Queue rather than auto-indexing. " +
    "Second, categorize Audience, Topic, Style, and Tone, and extract a verbatim exemplary quote strictly under 35 words.";

  const jsonSchema = {
    type: 'OBJECT',
    properties: {
      isAiGenerated: { type: 'BOOLEAN', description: 'True if generated by an LLM/GenAI agent, automated speech-to-text, AI-drafted legal/regulatory cover sheet or cross-reference table, strategy/remediation memo, or refers to Wryen in third person (e.g. Mr. Meek, Geoffrey Wryen Meek)' },
      rejectionReason: { type: 'STRING', description: 'If isAiGenerated is true, brief reason why it fails Rule 1' },
      hasAmbiguity: { type: 'BOOLEAN', description: 'True if co-authored, boilerplate charter, AI-assisted, or uncertain human authorship (routes to Review_Queue)' },
      audience: { type: 'STRING' },
      topic: { type: 'STRING' },
      style: { type: 'STRING' },
      tone: { type: 'STRING' },
      exemplaryQuote: { type: 'STRING', description: 'Verbatim quote from text under 35 words showcasing voice' },
      strategicNotes: { type: 'STRING', description: 'Brief editorial note on how this sample demonstrates Wryen writing style' },
      confidenceScore: { type: 'NUMBER', description: 'Confidence between 0.0 and 1.0 that Wryen is the human author (keep < 0.85 if uncertain or AI-assisted)' }
    },
    required: [
      'isAiGenerated', 'rejectionReason', 'hasAmbiguity',
      'audience', 'topic', 'style', 'tone',
      'exemplaryQuote', 'strategicNotes', 'confidenceScore'
    ]
  };

  const payload = {
    contents: [{ parts: [{ text: 'Document Title: ' + documentTitle + '\n\nText Sample:\n' + textContent }] }],
    systemInstruction: { parts: [{ text: systemInstruction }] },
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: jsonSchema,
      temperature: 0.1
    }
  };

  const ladder = (config && config.MODEL_LADDER) ? config.MODEL_LADDER : (config && config.GEMINI_MODEL ? [config.GEMINI_MODEL] : DEFAULT_CONFIG.MODEL_LADDER);
  Logger.log('[CLASSIFY] Calling Gemini for "' + documentTitle + '" (' + (textContent ? textContent.length : 0) + ' chars)');
  const result = callGeminiAPI(payload, apiKey, ladder, {
    throwOnFailure: true,
    isTimeExpiring: function() { return !!(budget && budget.isTimeExpiring()); }
  });
  if (!result) {
    throw new Error('All Gemini models in dynamic ladder failed or exhausted quota');
  }
  return result;
}

/**
 * Rule 1 pre-screen through the Gemini Decisions API (gemini-decision-1, 0 output tokens).
 * Returns { isAiGenerated, hasAmbiguity, selected, confidence } or null when the pre-screen is
 * off (script property RULE1_DECISIONS_PRESCREEN = 'off'), unavailable, or fails, in which
 * case the caller runs the full classifySampleWithGemini path unchanged.
 * Only an 'ai_generated' answer at or above AI_REJECTION_CONFIDENCE_THRESHOLD (System_Config,
 * independent of CONFIDENCE_THRESHOLD) skips extraction; lower-confidence AI or 'ambiguous'
 * answers set hasAmbiguity so the sample still gets extracted but routes to Review_Queue.
 * RULE1_DECISIONS_PRESCREEN = 'shadow' calls /v1beta/decisions and logs the verdict but returns null, so a
 * live test can compare verdicts with full extraction before the pre-screen acts on any file.
 * After the first failed call in a run (other than a daily-quota ban, which the ban itself skips),
 * the pre-screen stays off for the rest of that run, so a wrong endpoint or a per-minute limit
 * costs one call, not one per file.
 */
function prescreenRule1WithDecisions(textContent, documentTitle, config) {
  if (typeof SparkCore === "undefined" || !SparkCore.callDecisionsAPI || !SparkCore.getChoiceDecision) return null;
  if (PRESCREEN_RUN_STATE.disabledReason) return null;
  const props = PropertiesService.getScriptProperties();
  const mode = String(props.getProperty('RULE1_DECISIONS_PRESCREEN') || '').trim().toLowerCase();
  if (mode === 'off') return null;
  const apiKey = props.getProperty('GEMINI_API_KEY');
  if (!apiKey) return null;

  const questions = {
    rule1_authorship: {
      type: 'choice',
      instructions: 'Classify the authorship of this document sample for Rule 1 style-index screening.',
      criteria: {
        human_authored: "Prose written by Wryen Meek in Wryen's own first-person voice.",
        ai_generated: 'LLM/GenAI output, automated transcript, AI-drafted legal or regulatory filing or cross-reference table, templated strategy/remediation memo, or text referring to Wryen in the third person (e.g. Mr. Meek, Geoffrey Wryen Meek).',
        ambiguous: 'Co-authored, boilerplate charter, AI-assisted, or human authorship uncertain.'
      }
    }
  };
  const input = 'Document Title: ' + documentTitle + '\n\nText Sample:\n' + textContent;

  try {
    const res = SparkCore.callDecisionsAPI(input, questions, apiKey);
    const answer = res && res.ok ? SparkCore.getChoiceDecision(res.results, 'rule1_authorship') : null;
    if (!answer) {
      const reason = res && res.reason ? res.reason : 'NO_ANSWER';
      Logger.log('[RULE1_PRESCREEN] Skipped for "' + documentTitle + '" (' + reason + '); using full extraction.');
      if (reason !== 'DAILY_QUOTA' && reason !== 'DAILY_QUOTA_BANNED') {
        PRESCREEN_RUN_STATE.disabledReason = reason;
        Logger.log('[RULE1_PRESCREEN] Off for the rest of this run after ' + reason + '.');
      }
      return null;
    }
    // Separate from CONFIDENCE_THRESHOLD so lowering the auto-index bar does not also reject
    // human writing at lower AI confidence (a rejection sticks through the file's description tag).
    const threshold = parseUnitIntervalSetting(config && config.AI_REJECTION_CONFIDENCE_THRESHOLD, DEFAULT_CONFIG.AI_REJECTION_CONFIDENCE_THRESHOLD);
    const isAi = answer.selectedOptionId === 'ai_generated';
    const verdict = {
      isAiGenerated: isAi && answer.confidence >= threshold,
      hasAmbiguity: answer.selectedOptionId === 'ambiguous' || (isAi && answer.confidence < threshold),
      selected: answer.selectedOptionId,
      confidence: answer.confidence
    };
    if (mode === 'shadow') {
      Logger.log('[RULE1_PRESCREEN] SHADOW "' + documentTitle + '" -> ' + verdict.selected + ' (' + verdict.confidence + '); would ' +
        (verdict.isAiGenerated ? 'reject' : verdict.hasAmbiguity ? 'route to Review_Queue' : 'extract') + '; not acted on.');
      return null;
    }
    Logger.log('[RULE1_PRESCREEN] "' + documentTitle + '" -> ' + verdict.selected + ' (' + verdict.confidence + ')');
    return verdict;
  } catch (err) {
    Logger.log('[RULE1_PRESCREEN] Error for "' + documentTitle + '": ' + err.toString() + '; using full extraction.');
    PRESCREEN_RUN_STATE.disabledReason = 'EXCEPTION';
    return null;
  }
}

/** Per-execution pre-screen state; runScanBatch resets it at the start of each run. */
const PRESCREEN_RUN_STATE = { disabledReason: null };

/**
 * Syncs novel taxonomy values into Audiences, Topics, Styles, and Tones tabs matching live column schemas
 */
function syncTaxonomy(ss, config, classification, docTitle, docYear) {
  const specs = [
    {
      sheetName: config.SHEETS.AUDIENCES,
      val: classification.audience,
      rowBuilder: v => [v, 'Target audience identified during style index ingestion.', `${docTitle} (${docYear})`]
    },
    {
      sheetName: config.SHEETS.TOPICS,
      val: classification.topic,
      rowBuilder: v => [v, 'Primary subject domain identified during style index ingestion.']
    },
    {
      sheetName: config.SHEETS.STYLES,
      val: classification.style,
      rowBuilder: v => [v, 'Structural writing style marker identified during style index ingestion.']
    },
    {
      sheetName: config.SHEETS.TONES,
      val: classification.tone,
      rowBuilder: v => [v, 'Attitudinal/emotional register identified during style index ingestion.']
    }
  ];

  specs.forEach(spec => {
    if (!spec.val) return;
    const sheet = ss.getSheetByName(spec.sheetName);
    if (!sheet) return;
    const existing = sheet.getLastRow() > 1
      ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues().flat().map(s => String(s).trim().toLowerCase())
      : [];
    if (!existing.includes(String(spec.val).trim().toLowerCase())) {
      appendRowsInBatch(sheet, [spec.rowBuilder(spec.val)]);
    }
  });
}

/**
 * Weekly job: Consolidates Review_Queue items into a single actionable Google Task
 */
function syncWeeklyReviewTasks() {
  const ss = SpreadsheetApp.openById(DEFAULT_CONFIG.SPREADSHEET_ID);
  const config = loadSystemConfig(ss);
  const reviewSheet = ss.getSheetByName(config.SHEETS.REVIEW_QUEUE);
  if (!reviewSheet || reviewSheet.getLastRow() <= 1) return;

  const rows = reviewSheet.getDataRange().getValues();
  const pending = [];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][11] === 'PENDING_REVIEW') {
      pending.push({ rowIdx: i + 1, name: rows[i][0], url: rows[i][1], score: Number(rows[i][10] || 0) });
    }
  }
  if (pending.length === 0) return;

  const taskTitle = 'Weekly Writing Style Index Review (' + pending.length + ' Pending)';
  let body = 'Review the following borderline or co-authored writing samples in Review_Queue:\n' + ss.getUrl() + '\n\n';
  pending.slice(0, 15).forEach(p => {
    body += '• ' + p.name + ' (Confidence: ' + (p.score * 100).toFixed(0) + '%)\n  ' + p.url + '\n';
  });

  if (typeof SparkCore !== "undefined" && SparkCore.createTaskAlert) {
    SparkCore.createTaskAlert(taskTitle, body, { dueDays: 2 });
    Logger.log('Created consolidated weekly Google Task for ' + pending.length + ' items.');
    return;
  }

  try {
    const task = Tasks.newTask();
    task.title = taskTitle;
    task.notes = body;
    const due = new Date();
    due.setDate(due.getDate() + 2);
    task.due = due.toISOString();
    Tasks.Tasks.insert(task, '@default');
    Logger.log('Created consolidated weekly Google Task for ' + pending.length + ' items.');
  } catch (e) {
    handleScriptError(ss, config, 'Google Tasks Sync Failed', e);
  }
}

/**
 * Monthly job: Uses Gemini API to perform semantic clustering on taxonomy terms and stages merge proposals
 */
function runMonthlyTaxonomyClustering() {
  const ss = SpreadsheetApp.openById(DEFAULT_CONFIG.SPREADSHEET_ID);
  const config = loadSystemConfig(ss);
  const categories = [config.SHEETS.AUDIENCES, config.SHEETS.TOPICS, config.SHEETS.STYLES, config.SHEETS.TONES];
  const proposalsSheet = ss.getSheetByName(config.SHEETS.TAXONOMY_PROPOSALS);

  categories.forEach(cat => {
    const sheet = ss.getSheetByName(cat);
    if (!sheet || sheet.getLastRow() <= 1) return;
    const terms = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues().flat().filter(Boolean);
    if (terms.length < 3) return;
    try {
      const prompt = 'Group near-synonyms or redundant terms in this list into clean canonical parent terms:\n' + JSON.stringify(terms);
      const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
      if (!apiKey) throw new Error('GEMINI_API_KEY script property missing');
      const schema = {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            canonicalTerm: { type: 'STRING' },
            mergedTerms: { type: 'ARRAY', items: { type: 'STRING' } }
          },
          required: ['canonicalTerm', 'mergedTerms']
        }
      };
      const payload = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.1 }
      };
      const ladder = (config && config.MODEL_LADDER) ? config.MODEL_LADDER : (config && config.GEMINI_MODEL ? [config.GEMINI_MODEL] : DEFAULT_CONFIG.MODEL_LADDER);
      const clusters = callGeminiAPI(payload, apiKey, ladder);
      if (clusters && Array.isArray(clusters)) {
        clusters.forEach(c => {
          if (c.mergedTerms && c.mergedTerms.length > 1) {
            appendRowsInBatch(proposalsSheet, [[cat, c.canonicalTerm, c.mergedTerms.join(', '), 'PENDING_APPROVAL']]);
          }
        });
      }
    } catch (err) {
      handleScriptError(ss, config, 'Taxonomy clustering failed for category: ' + cat, err);
    }
  });
}

/**
 * Writes evaluation record to Evals_Log tab for closed-loop feedback
 */
function logEvalRecord(ss, config, file, classification, actionType) {
  const evalSheet = ss.getSheetByName(config.SHEETS.EVALS_LOG);
  if (!evalSheet) return;
  appendRowsInBatch(evalSheet, [[new Date(), file.getName(), file.getId(), JSON.stringify(classification), '', actionType]]);
}

/**
 * Error handler creating or updating urgent Google Tasks and logging errors.
 * Delegates to SparkCore.upsertAlertTask to deduplicate open alert tasks by provenance marker.
 */
function handleScriptError(ss, config, contextMessage, error) {
  Logger.log('CRITICAL: ' + contextMessage + ' | ' + error.toString());
  try {
    const alertCategory = contextMessage.includes('Quota')
      ? 'QUOTA_EXHAUSTED'
      : contextMessage.split(':')[0].trim().replace(/\s+/g, '_');
    const alertTitle = 'URGENT System Alert: ' + contextMessage;
    const alertBody = 'System error occurred during Writing Style Index pipeline execution:\n\n' + error.toString();
    const alertOptions = {
      dueIsoString: new Date().toISOString(),
      fallbackEmail: (config && config.PRIMARY_USER_EMAIL) || DEFAULT_CONFIG.PRIMARY_USER_EMAIL
    };

    const scriptProps = PropertiesService.getScriptProperties();
    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
    const alertMarker = '[Spark-Alert: ' + alertCategory + ']';
    const alertKey = 'LAST_ALERT_' + alertCategory;
    const alertedToday = scriptProps.getProperty(alertKey) === today;

    if (typeof SparkCore !== "undefined" && SparkCore.upsertAlertTask) {
      if (alertedToday) {
        // Daily guard: refresh an open alert task in place, but never create a new task or send
        // the fallback email again today (a Tasks outage would otherwise email once per failure).
        SparkCore.upsertAlertTask(alertCategory, alertTitle, alertBody, Object.assign({}, alertOptions, { updateOnly: true }));
        Logger.log('Suppressed new alert Google Task / email for today (' + alertCategory + '): ' + contextMessage);
        return;
      }
      SparkCore.upsertAlertTask(alertCategory, alertTitle, alertBody, alertOptions);
      scriptProps.setProperty(alertKey, today);
      return;
    }

    if (alertedToday) {
      Logger.log('Suppressed duplicate alert Google Task for today (' + alertCategory + '): ' + contextMessage);
      return;
    }

    const alertNotes = alertMarker + '\n' + alertBody;
    if (typeof SparkCore !== "undefined" && SparkCore.createTaskAlert) {
      SparkCore.createTaskAlert(alertTitle, alertNotes, alertOptions);
      scriptProps.setProperty(alertKey, today);
      return;
    }

    const task = Tasks.newTask();
    task.title = alertTitle;
    task.notes = alertNotes;
    task.due = alertOptions.dueIsoString;
    Tasks.Tasks.insert(task, '@default');
    scriptProps.setProperty(alertKey, today);
  } catch (e) {
    Logger.log('Failed to dispatch alert Google Task: ' + e.toString());
  }
}

/**
 * Comprehensive test suite (Dry Run) verifying config, remediation, deduplication, regexes, Tasks API, and connectivity
 */
function testDryRun() {
  Logger.log('--- STARTING COMPREHENSIVE DRY RUN ---');
  try {
    const ss = SpreadsheetApp.openById(DEFAULT_CONFIG.SPREADSHEET_ID);
    Logger.log('[PASS] Spreadsheet accessed: ' + ss.getName());
    const config = loadSystemConfig(ss);
    Logger.log('[PASS] Dynamic configuration loaded & auxiliary tabs verified.');
    remediateStyleIndexSheet(ss, config);
    Logger.log('[PASS] Spreadsheet dates, duplicate URLs, and taxonomy descriptions remediated.');
    const indexedIds = getIndexedFileIds(ss, config);
    Logger.log('[PASS] Extracted ' + indexedIds.size + ' deduplicated File IDs across Master, Queue, and Rejected tabs.');
    if (isTitleExcluded('Invoice_2026_01.pdf', config.EXCLUDED_TITLE_KEYWORDS)) {
      Logger.log('[PASS] Excluded title keyword pre-filter verified.');
    }
    const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
    if (apiKey) {
      Logger.log('[PASS] GEMINI_API_KEY script property is set.');
      const ladder = getDynamicModelLadder(apiKey, config.MODEL_LADDER);
      Logger.log('[PASS] Active model ladder: ' + ladder.join(' -> '));
    } else {
      Logger.log('[WARN] GEMINI_API_KEY script property is not set yet.');
    }
    Tasks.Tasklists.list();
    Logger.log('[PASS] Google Tasks API integration verified.');
  } catch (e) {
    Logger.log('[FAIL] Dry run error: ' + e.toString());
  }
  probeReadOnlyServiceAccess(DEFAULT_CONFIG.SPREADSHEET_ID);
  Logger.log('--- DRY RUN COMPLETE ---');
}

/**
 * Read-only probes for the services the corpus phases depend on: Drive v3 Advanced Service
 * (Revisions, Comments) and the Gmail v1 Advanced Service (read-only scope). Each probe reads at
 * most one item and never writes.
 * A failing probe logs [FAIL] and does not stop the others. Returns { service: boolean }.
 */
function probeReadOnlyServiceAccess(fileId) {
  const results = {};
  const probe = function(service, fn) {
    try {
      const detail = fn();
      results[service] = true;
      Logger.log('[PASS] ' + service + ' read-only access verified' + (detail ? ' (' + detail + ').' : '.'));
    } catch (e) {
      results[service] = false;
      Logger.log('[FAIL] ' + service + ' read-only access failed: ' + e.toString());
    }
  };
  const requireDrive = function(resource) {
    if (typeof Drive === 'undefined' || !Drive[resource]) {
      throw new Error('Drive Advanced Service (v3) is not enabled; add it under Services (+) as "Drive".');
    }
  };

  probe('Drive.Revisions.list', function() {
    requireDrive('Revisions');
    const res = Drive.Revisions.list(fileId, { pageSize: 1, fields: 'revisions(id, modifiedTime)' });
    return ((res && res.revisions) || []).length + ' revision(s) returned';
  });
  probe('Drive.Comments.list', function() {
    requireDrive('Comments');
    const res = Drive.Comments.list(fileId, { pageSize: 1, includeDeleted: false, fields: 'comments(id)' });
    return ((res && res.comments) || []).length + ' comment(s) returned';
  });
  probe('Gmail.Users.Messages.list', function() {
    if (typeof Gmail === 'undefined' || !Gmail.Users || !Gmail.Users.Messages) {
      throw new Error('Gmail Advanced Service (v1) is not enabled; add it under Services (+) as "Gmail".');
    }
    const res = Gmail.Users.Messages.list('me', { q: 'in:sent', maxResults: 1, fields: 'messages(id)' });
    return ((res && res.messages) || []).length + ' sent message(s) returned';
  });
  return results;
}

/**
 * Checks whether an HTTP 429 response is due to exceeding the daily quota (RPD)
 * vs a transient per-minute rate limit (RPM).
 * Delegates to SparkCore.GeminiFleet.isDailyQuotaError.
 */
function isDailyQuotaError(statusCode, responseText) {
  if (typeof SparkCore !== "undefined" && SparkCore.isDailyQuotaError) {
    return SparkCore.isDailyQuotaError(statusCode, responseText);
  }
  if (statusCode !== 429) return false;
  if (!responseText) return false;
  const text = responseText.toLowerCase();
  return (
    text.includes("per day") ||
    text.includes("perday") ||
    text.includes("requests per day") ||
    text.includes("daily") ||
    text.includes("free tier per day") ||
    text.includes("quota exceeded for quota metric 'generatecontent requests' and limit 'generatecontent requests per day")
  );
}

/**
 * Calculates remaining seconds until the next Pacific midnight (America/Los_Angeles),
 * when Google AI Studio daily quotas reset.
 * Delegates to SparkCore.GeminiFleet.getSecondsUntilPacificMidnight.
 */
function getSecondsUntilPacificMidnight() {
  if (typeof SparkCore !== "undefined" && SparkCore.GeminiFleet) {
    return SparkCore.GeminiFleet.getSecondsUntilPacificMidnight
      ? SparkCore.GeminiFleet.getSecondsUntilPacificMidnight()
      : SparkCore.GeminiFleet.getSecondsUntilUtcMidnight();
  }
  try {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).formatToParts(now);
    const map = {};
    parts.forEach(function(p) { map[p.type] = parseInt(p.value, 10); });
    const hour = (map.hour === 24 ? 0 : map.hour) || 0;
    const minute = map.minute || 0;
    const second = map.second || 0;
    return Math.max(60, 86400 - (hour * 3600 + minute * 60 + second));
  } catch (_e) {
    const now = new Date();
    const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 8, 0, 0));
    return Math.max(60, Math.floor((tomorrow.getTime() - now.getTime()) / 1000));
  }
}

/**
 * Backwards-compatible alias for getSecondsUntilPacificMidnight.
 */
function getSecondsUntilUtcMidnight() {
  return getSecondsUntilPacificMidnight();
}

/**
 * Marks a model as daily-exhausted across CacheService and ScriptProperties.
 * Delegates to SparkCore.GeminiFleet.markModelDailyExhausted.
 */
function markModelDailyExhausted(model) {
  if (typeof SparkCore !== "undefined" && SparkCore.GeminiFleet) {
    return SparkCore.GeminiFleet.markModelDailyExhausted(model);
  }
}

/**
 * Checks if a model is currently flagged as having exceeded its daily quota limit.
 * Delegates to SparkCore.GeminiFleet.isModelDailyExhausted.
 */
function isModelDailyExhausted(model) {
  if (typeof SparkCore !== "undefined" && SparkCore.GeminiFleet) {
    return SparkCore.GeminiFleet.isModelDailyExhausted(model);
  }
  return false;
}

/**
 * Dynamically queries the Gemini API to discover all available models supporting generateContent.
 * Delegates to SparkCore.discoverAvailableModels.
 */
function discoverAvailableModels(apiKey) {
  if (typeof SparkCore !== "undefined" && SparkCore.discoverAvailableModels) {
    return SparkCore.discoverAvailableModels(apiKey);
  }
  return DEFAULT_CONFIG.MODEL_LADDER;
}

/**
 * Assembles the active dynamic model ladder.
 * Delegates to SparkCore.GeminiFleet.getDynamicModelLadder.
 */
function getDynamicModelLadder(apiKey, configLadder) {
  if (typeof SparkCore !== "undefined" && SparkCore.GeminiFleet) {
    return SparkCore.GeminiFleet.getDynamicModelLadder(apiKey, configLadder);
  }
  return [];
}

/**
 * Invokes the Gemini API via UrlFetchApp with dynamic fallback ladder and quota tracking.
 * Delegates to SparkCore.callGeminiAPI.
 */
function callGeminiAPI(payload, apiKey, modelOrLadder, options) {
  if (typeof SparkCore !== "undefined" && SparkCore.callGeminiAPI) {
    const res = SparkCore.callGeminiAPI(payload, apiKey, modelOrLadder, options);
    if (res && res._modelUsed) {
      Logger.log('[SUCCESS] Style classification succeeded using model: "' + res._modelUsed + '"');
    }
    return res;
  }
  return null;
}

/**
 * Ownership of each file seen in this execution, recorded where its owner is read. Every description tag write
 * (tagAsAiGenerated, tagAsHumanAuthored) checks canTagFile, so no tagging path, including one added later, can
 * stamp a file Wryen does not own or whose owner this run never checked.
 */
const FILE_OWNERSHIP = new Map();

function recordFileOwnership(fileId, isOwned) {
  FILE_OWNERSHIP.set(fileId, !!isOwned);
}

function canTagFile(fileId) {
  if (FILE_OWNERSHIP.get(fileId) === true) return true;
  Logger.log('[SKIP_TAG] Not tagging ' + fileId + ': ' +
    (FILE_OWNERSHIP.has(fileId) ? 'not owned by the primary user' : 'owner not checked in this run'));
  return false;
}

/**
 * Stamps a Drive file as AI-generated in its Schema v1 JSONL description (preserving existing metadata).
 * Delegates to SparkCore.tagAsAiGenerated if available. Files Wryen does not own are never tagged (canTagFile).
 */
function tagAsAiGenerated(fileId, generatorName, extraTags) {
  if (!canTagFile(fileId)) return null;
  if (typeof SparkCore !== "undefined" && SparkCore.tagAsAiGenerated) {
    return SparkCore.tagAsAiGenerated(fileId, generatorName, extraTags);
  }
  const file = DriveApp.getFileById(fileId);
  let meta = {};
  try {
    const raw = (file.getDescription() || '').trim();
    if (raw.startsWith('{')) meta = JSON.parse(raw);
  } catch (_e) {
    Logger.log('[WARN] Invalid existing JSON metadata on file: ' + ((_e && _e.message) || _e));
  }

  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  ['AI-Generated'].concat(extraTags || []).forEach(function(t) {
    if (t && tags.indexOf(t) === -1) tags.push(t);
  });

  meta.schema_v = meta.schema_v || 1;
  meta.author_type = 'ai_generated';
  meta.generator = generatorName || meta.generator || 'gemini_auto';
  meta.tags = tags;
  meta.tagged_at = new Date().toISOString();

  file.setDescription(JSON.stringify(meta));
}

/**
 * Stamps an auto-indexed human-authored Drive file with Schema v1 JSONL metadata (preserving existing fields).
 * Delegates to SparkCore.updateFileMetadata if available.
 */
function tagAsHumanAuthored(file, classification) {
  if (!canTagFile(file.getId())) return null;
  const extraTags = [classification && classification.topic, classification && classification.style].filter(Boolean);
  const updates = {
    schema_v: 1,
    author_type: 'human',
    tagged_by: 'writing_style_index',
    confidence: classification ? classification.confidenceScore : undefined,
    tagged_at: new Date().toISOString()
  };
  if (typeof SparkCore !== "undefined" && SparkCore.updateFileMetadata) {
    return SparkCore.updateFileMetadata(file.getId(), updates, extraTags);
  }
  let meta = {};
  try {
    const raw = (file.getDescription() || '').trim();
    if (raw.startsWith('{')) meta = JSON.parse(raw);
  } catch (_e) {
    Logger.log('[WARN] Invalid existing JSON metadata on file: ' + ((_e && _e.message) || _e));
  }
  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  extraTags.forEach(function(t) {
    if (t && tags.indexOf(t) === -1) tags.push(t);
  });
  Object.assign(meta, updates, { tags: tags });
  const serialized = JSON.stringify(meta);
  if (serialized.length <= 1024) {
    file.setDescription(serialized);
  } else {
    meta.tags = tags.slice(0, 5);
    file.setDescription(JSON.stringify(meta).substring(0, 1024));
  }
}

/**
 * Zero-token check for embedded AI-generated provenance markers in document text (Rule 1).
 */
function hasAiProvenanceMarker(textContent) {
  if (!textContent) return false;
  const sample = String(textContent);
  if (/spark-provenance\s*:\s*ai_generated/i.test(sample)) return true;
  if (/"author_type"\s*:\s*"ai_generated"/i.test(sample)) return true;
  return false;
}

/**
 * Zero-token check for AI-generated JSONL description metadata (Rule 1).
 * Delegates to SparkCore.isAiTaggedInDescription if available.
 */
function isAiTaggedInDescription(file) {
  if (typeof SparkCore !== "undefined" && SparkCore.isAiTaggedInDescription) {
    return SparkCore.isAiTaggedInDescription(file);
  }
  try {
    const raw = (file.getDescription() || '').trim();
    if (!raw.startsWith('{')) return false;
    const meta = JSON.parse(raw);
    return (
      meta.author_type === 'ai_generated' ||
      meta.ai_generated === true ||
      (Array.isArray(meta.tags) && meta.tags.indexOf('AI-Generated') !== -1)
    );
  } catch (_e) {
    return false;
  }
}
```
