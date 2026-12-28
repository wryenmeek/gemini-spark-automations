# GTD State Machine Automation — Code.gs

Mirror of `projects/gtd-state-machine/Code.gs`.

```javascript
/**
 * GTD State Machine Automation (Code.gs)
 * Bound Spreadsheet: GTD_Control_Plane (1g8rKl7G2ruW5NEHtD7gGEOy64dhs1nmcCyvO7q7v-Yk)
 * Library Dependency: SparkCore
 */

const GTD_CONFIG = {
  CONTROL_PLANE_ID: '1g8rKl7G2ruW5NEHtD7gGEOy64dhs1nmcCyvO7q7v-Yk',
  AUTOMATION_CONTROL_PLANE_ID: '13XUywbF6EFQRCsFqTXvP9UzuSM-6601XDoM8FbG43G8',
  RUN_TELEMETRY_TAB: 'Run_Telemetry',
  PIPELINE_NAME: 'GTD-State-Machine-Automation',
  EXECUTION_ENGINE: 'Apps Script',
  LOGS_FOLDER_ID: '1Fzszn31Mb0rPRB-DS-BW2i501Bu_qk2g',
  CONFIDENCE_THRESHOLD: 0.85,
  BATCH_SIZE: 15,
  MAX_RUN_TIME_MS: 240000,
  STALE_DAYS: 3,
  SUBSCRIPTION_AUDIT_TAB: 'Subscription_Audit',
  SUBSCRIPTION_HEADER_ROW: 6,
  SUBSCRIPTION_SCAN_BATCH_SIZE: 100,
  SUBSCRIPTION_SCAN_MAX_THREADS: 250,
  SUBSCRIPTION_SKIP_DECISIONS: ['Keep', 'Unsubscribed', 'Filter Promoted'],
  PAID_SUBSCRIPTION_AUDIT_TAB: 'Paid_Subscription_Audit',
  PAID_SUBSCRIPTION_HEADER_ROW: 6,
  PAID_SUBSCRIPTION_SCAN_BATCH_SIZE: 100,
  PAID_SUBSCRIPTION_SCAN_MAX_THREADS: 250,
  PAID_SUBSCRIPTION_SKIP_DECISIONS: ['Keep', 'Canceled', 'Not a Subscription'],
  PAID_SUBSCRIPTION_RESURFACE_SIGNALS: ['Price Increase', 'Upcoming Renewal'],
  GTD_LABELS: [
    'GTD/Next-Action',
    'GTD/Waiting-For',
    'GTD/Scheduled',
    'GTD/Someday',
    'GTD/Done'
  ],
  REF_LABELS: {
    PENDING: 'references/pending',
    REVIEWED: 'references/reviewed'
  }
};

/**
 * Defensive execution-budget guard supporting both isTimeExpiring() and isExpired().
 */
function isBudgetExpired_(budget) {
  if (!budget) return false;
  if (typeof budget.isTimeExpiring === 'function') return budget.isTimeExpiring();
  if (typeof budget.isExpired === 'function') return budget.isExpired();
  return Boolean(budget.isExpired);
}

/**
 * Appends one run row to Automation_Control_Plane -> Run_Telemetry (spec Section 6.1):
 * Run Timestamp, Pipeline Name, Execution Engine, Run Status, Items Processed,
 * Items Queued / Flagged, Tokens / Model Used, Errors, Output Link, Run Summary.
 * Never throws: if the control plane is unavailable, logs a [WARN] and returns false so
 * the calling run is not failed by a telemetry outage.
 */
function logRunTelemetry_(entry) {
  try {
    var controlPlane = SpreadsheetApp.openById(GTD_CONFIG.AUTOMATION_CONTROL_PLANE_ID);
    var sheet = controlPlane ? controlPlane.getSheetByName(GTD_CONFIG.RUN_TELEMETRY_TAB) : null;
    if (!sheet) {
      throw new Error('Missing tab: ' + GTD_CONFIG.RUN_TELEMETRY_TAB);
    }
    var row = [
      entry.runTimestamp || new Date().toISOString(),
      GTD_CONFIG.PIPELINE_NAME,
      GTD_CONFIG.EXECUTION_ENGINE,
      entry.status,
      entry.itemsProcessed || 0,
      entry.itemsQueued || 0,
      entry.tokensModel || '0 / N/A',
      entry.errors || '',
      entry.outputLink || '',
      entry.summary || ''
    ];
    SparkCore.SheetKit.batchAppendRows(sheet, [row]);
    return true;
  } catch (err) {
    Logger.log('[WARN] Run_Telemetry write skipped (' + (entry && entry.status) + '): ' +
      String(err && err.message ? err.message : err));
    return false;
  }
}

/**
 * Link to GTD_Control_Plane (and the Subscription_Audit tab when available) for Run_Telemetry.
 */
function auditSheetLink_(auditSheet) {
  var base = 'https://docs.google.com/spreadsheets/d/' + GTD_CONFIG.CONTROL_PLANE_ID + '/edit';
  if (auditSheet && typeof auditSheet.getSheetId === 'function') {
    return base + '#gid=' + auditSheet.getSheetId();
  }
  return base;
}

/**
 * Installs recurring daily (8:45 AM), Thursday paid subscription audit (4:00 PM),
 * Friday subscription audit (3:00 PM), and Sunday weekly GTD audit (6:00 PM) triggers.
 */
function setupGtdTriggers() {
  SparkCore.Harness.installDailyTrigger('runDailyGtdTriage', 8, 45);
  SparkCore.Harness.installWeeklyTrigger('runWeeklyPaidSubscriptionAudit', ScriptApp.WeekDay.THURSDAY, 16);
  SparkCore.Harness.installWeeklyTrigger('runWeeklySubscriptionAudit', ScriptApp.WeekDay.FRIDAY, 15);
  SparkCore.Harness.installWeeklyTrigger('runWeeklyGtdAudit', ScriptApp.WeekDay.SUNDAY, 18);
  Logger.log('[SUCCESS] Installed GTD daily, Thursday paid subscription audit, Friday subscription audit, and Sunday weekly triggers.');
}

/**
 * Weekly self-review audit entry point (Sunday 6:00 PM).
 */
function runWeeklyGtdAudit() {
  return SparkCore.Harness.withScriptLock(runWeeklyGtdAudit_, {
    contextName: 'GTD State Machine runWeeklyGtdAudit',
    fallbackValue: { status: 'LOCKED' }
  });
}

function runWeeklyGtdAudit_() {
  const ss = SpreadsheetApp.openById(GTD_CONFIG.CONTROL_PLANE_ID);
  const configMap = readSystemConfig_(ss);
  const staleRefs = findStalePendingReferences(GTD_CONFIG.STALE_DAYS);
  Logger.log('[WEEKLY_AUDIT] Checked stale references: ' + staleRefs.length + ' (week ' + (configMap.CURRENT_WEEK_ID || 'unknown') + ')');
  return {
    status: 'SUCCESS',
    weekId: configMap.CURRENT_WEEK_ID || null,
    staleReferences: staleRefs.length
  };
}

/**
 * Pre-flight dry run validating GTD_Control_Plane tabs, System_Config cadence, labels, and API key.
 */
function testGtdDryRun() {
  const ss = SpreadsheetApp.openById(GTD_CONFIG.CONTROL_PLANE_ID);
  const requiredTabs = [
    'System_Config',
    'State_Ledger',
    'Sender_Rules',
    'Weekly_Log_Registry',
    GTD_CONFIG.SUBSCRIPTION_AUDIT_TAB,
    GTD_CONFIG.PAID_SUBSCRIPTION_AUDIT_TAB
  ];
  const missingTabs = requiredTabs.filter(function(name) {
    return !ss.getSheetByName(name);
  });

  const configMap = readSystemConfig_(ss);
  const paidSubscriptionCadenceConfigured = Boolean(configMap.PAID_SUBSCRIPTION_AUDIT_CADENCE);

  const missingLabels = GTD_CONFIG.GTD_LABELS
    .concat([GTD_CONFIG.REF_LABELS.PENDING, GTD_CONFIG.REF_LABELS.REVIEWED])
    .filter(function(labelName) {
      return !GmailApp.getUserLabelByName(labelName);
    });

  const apiKeyConfigured = Boolean(
    PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY')
  );

  const report = {
    ok: missingTabs.length === 0 && missingLabels.length === 0 && apiKeyConfigured && paidSubscriptionCadenceConfigured,
    missingTabs: missingTabs,
    missingLabels: missingLabels,
    apiKeyConfigured: apiKeyConfigured,
    paidSubscriptionCadenceConfigured: paidSubscriptionCadenceConfigured
  };
  Logger.log('[DRY_RUN] ' + JSON.stringify(report));
  return report;
}

/**
 * Main daily entry point (8:45 AM).
 */
function runDailyGtdTriage() {
  return SparkCore.Harness.withScriptLock(runDailyGtdTriage_, {
    contextName: 'GTD State Machine runDailyGtdTriage',
    fallbackValue: { status: 'LOCKED' }
  });
}

function runDailyGtdTriage_() {
  const budget = SparkCore.Harness.createExecutionBudget(GTD_CONFIG.MAX_RUN_TIME_MS);
  const ss = SpreadsheetApp.openById(GTD_CONFIG.CONTROL_PLANE_ID);

  try {
    const configMap = readSystemConfig_(ss);
    if (String(configMap.SYSTEM_STATE_MACHINE || 'ACTIVE').toUpperCase() !== 'ACTIVE') {
      Logger.log('[INFO] GTD State Machine is paused via System_Config.');
      return { status: 'PAUSED' };
    }

    const rules = loadSenderRules(ss);
    const refSync = syncReferenceRequestLabels();
    const staleRefs = findStalePendingReferences(GTD_CONFIG.STALE_DAYS);

    const threads = GmailApp.search('in:inbox -in:spam -in:trash', 0, GTD_CONFIG.BATCH_SIZE);
    const messagesByThread = threads.length > 0 ? (GmailApp.getMessagesForThreads(threads) || []) : [];
    const labelCache = threads.length > 0 ? buildGtdLabelCache_() : {};
    const executionRows = [];
    const transitionRows = [];
    const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');

    for (var i = 0; i < threads.length; i++) {
      if (isBudgetExpired_(budget)) {
        Logger.log('[BUDGET] Execution budget reached; exiting cleanly.');
        break;
      }
      var thread = threads[i];
      var result = processInboxThread_(thread, rules, apiKey, configMap, messagesByThread[i], labelCache);
      if (result && result.executionRow) {
        executionRows.push(result.executionRow);
      }
      if (result && result.transitionRow) {
        transitionRows.push(result.transitionRow);
      }
    }

    if (executionRows.length > 0 || transitionRows.length > 0) {
      var logSheet = ensureWeeklyLogSheet(ss, configMap);
      if (logSheet && executionRows.length > 0) {
        SparkCore.SheetKit.batchAppendRows(logSheet.getSheetByName('Execution_Log'), executionRows);
      }
      if (logSheet && transitionRows.length > 0) {
        SparkCore.SheetKit.batchAppendRows(logSheet.getSheetByName('State_Transitions'), transitionRows);
      }
    }

    return {
      status: 'SUCCESS',
      processed: executionRows.length,
      referencesSynced: refSync.swapped,
      staleReferences: staleRefs.length
    };
  } catch (err) {
    SparkCore.Harness.createTaskAlert(
      'URGENT: GTD Pipeline Execution Failure',
      String(err && err.message ? err.message : err)
    );
    throw err;
  }
}

/**
 * Deterministic zero-token sync for reference-request labels:
 * Swaps 'references/pending' -> 'references/reviewed' when a thread is GTD/Done
 * or its linked [GTD-Thread: <id>] Google Task is completed.
 */
function syncReferenceRequestLabels() {
  const pendingLabel = GmailApp.getUserLabelByName(GTD_CONFIG.REF_LABELS.PENDING);
  const reviewedLabel = GmailApp.getUserLabelByName(GTD_CONFIG.REF_LABELS.REVIEWED);
  const doneLabel = GmailApp.getUserLabelByName('GTD/Done');

  if (!pendingLabel || !reviewedLabel) {
    return { checked: 0, swapped: 0 };
  }

  const threads = GmailApp.search('label:"' + GTD_CONFIG.REF_LABELS.PENDING + '"', 0, 50);
  const completedThreadIds = getCompletedGtdTaskThreadIds_();
  var swapped = 0;

  for (var i = 0; i < threads.length; i++) {
    var thread = threads[i];
    var threadId = thread.getId();
    var labels = thread.getLabels().map(function(l) { return l.getName(); });
    var isDone = labels.indexOf('GTD/Done') !== -1 || completedThreadIds.has(threadId);

    if (isDone) {
      thread.removeLabel(pendingLabel);
      thread.addLabel(reviewedLabel);
      if (doneLabel && labels.indexOf('GTD/Done') === -1) {
        applyExclusiveGtdLabel(thread, 'GTD/Done');
      }
      swapped++;
    }
  }

  return { checked: threads.length, swapped: swapped };
}

/**
 * Returns pending reference threads older than maxAgeDays (default 3 days).
 */
function findStalePendingReferences(maxAgeDays) {
  var days = typeof maxAgeDays === 'number' ? maxAgeDays : GTD_CONFIG.STALE_DAYS;
  var threads = GmailApp.search(
    'label:"' + GTD_CONFIG.REF_LABELS.PENDING + '" older_than:' + days + 'd',
    0,
    25
  );
  return threads.map(function(t) {
    return {
      threadId: t.getId(),
      subject: t.getFirstMessageSubject(),
      lastMessageDate: t.getLastMessageDate().toISOString()
    };
  });
}

/**
 * Enforces Section 5.1 idempotency: checks open tasks for [GTD-Thread: <threadId>]
 * before calling Tasks.Tasks.insert().
 */
function ensureGtdTaskForThread(threadId, title, dueIso, notes) {
  var marker = '[GTD-Thread: ' + threadId + ']';
  var openTasks = (Tasks.Tasks.list('@default', {
    showCompleted: false,
    showHidden: false
  }).items || []);

  var existing = openTasks.some(function(task) {
    return task.notes && task.notes.indexOf(marker) !== -1;
  });

  if (existing) {
    return { created: false, marker: marker };
  }

  var fullNotes = marker + (notes ? '\n' + notes : '');
  var taskPayload = {
    title: title,
    notes: fullNotes
  };
  if (dueIso) {
    taskPayload.due = dueIso;
  }

  var inserted = Tasks.Tasks.insert(taskPayload, '@default');
  return { created: true, id: inserted && inserted.id ? inserted.id : null, marker: marker };
}

/**
 * Pre-fetches GTD/* and reference labels into a per-run lookup map
 * to avoid repeated GmailApp.getUserLabelByName() calls inside loops.
 */
function buildGtdLabelCache_() {
  var cache = {};
  var i;
  for (i = 0; i < GTD_CONFIG.GTD_LABELS.length; i++) {
    var gtdName = GTD_CONFIG.GTD_LABELS[i];
    cache[gtdName] = GmailApp.getUserLabelByName(gtdName);
  }
  var refKeys = Object.keys(GTD_CONFIG.REF_LABELS || {});
  for (i = 0; i < refKeys.length; i++) {
    var refName = GTD_CONFIG.REF_LABELS[refKeys[i]];
    if (refName && !Object.prototype.hasOwnProperty.call(cache, refName)) {
      cache[refName] = GmailApp.getUserLabelByName(refName);
    }
  }
  return cache;
}

function getCachedGtdLabel_(name, labelCache) {
  var hasCache = labelCache && typeof labelCache === 'object';
  if (hasCache && Object.prototype.hasOwnProperty.call(labelCache, name)) {
    return labelCache[name];
  }
  var label = GmailApp.getUserLabelByName(name);
  if (hasCache) {
    // Negative caching (storing null when missing) is intentional to avoid repeated lookups.
    labelCache[name] = label;
  }
  return label;
}

/**
 * Applies one GTD/* label while removing any other GTD/* labels (Check 2 mutual exclusion),
 * preserving cross-pipeline labels such as references/pending and references/reviewed.
 */
function applyExclusiveGtdLabel(thread, targetLabelName, labelCache) {
  var targetLabel = getCachedGtdLabel_(targetLabelName, labelCache);
  if (!targetLabel) {
    throw new Error('Missing GTD label: ' + targetLabelName);
  }

  for (var i = 0; i < GTD_CONFIG.GTD_LABELS.length; i++) {
    var candidateName = GTD_CONFIG.GTD_LABELS[i];
    if (candidateName !== targetLabelName) {
      var otherLabel = getCachedGtdLabel_(candidateName, labelCache);
      if (otherLabel) {
        thread.removeLabel(otherLabel);
      }
    }
  }
  thread.addLabel(targetLabel);
}

/**
 * Reads active Tier 1 Sender_Rules from GTD_Control_Plane.
 */
function loadSenderRules(ss) {
  var sheet = ss.getSheetByName('Sender_Rules');
  if (!sheet || sheet.getLastRow() < 4) return [];

  var rows = sheet.getDataRange().getValues();
  var rules = [];
  for (var r = 3; r < rows.length; r++) {
    var row = rows[r];
    if (!row[0] || String(row[9] || '').trim() !== 'Active') continue;
    rules.push({
      ruleId: String(row[0]).trim(),
      ruleName: String(row[1] || '').trim(),
      matchField: String(row[2] || '').trim(),
      matchOperator: String(row[3] || '').trim(),
      matchPattern: String(row[4] || '').trim(),
      targetState: String(row[5] || '').trim(),
      priority: String(row[6] || 'Medium').trim(),
      autoArchive: String(row[7] || '').toUpperCase() === 'TRUE',
      applyLabel: String(row[8] || '').toUpperCase() === 'TRUE',
      notes: String(row[10] || '').trim()
    });
  }
  return rules;
}

/**
 * Evaluates a message against active Tier 1 Sender_Rules (supports pipe-delimited patterns).
 */
function matchSenderRule(message, rules) {
  var sender = String(message.getFrom() || '').toLowerCase();
  var subject = String(message.getSubject() || '').toLowerCase();

  for (var i = 0; i < rules.length; i++) {
    var rule = rules[i];
    var patterns = rule.matchPattern.toLowerCase().split('|').map(function(p) {
      return p.trim();
    }).filter(Boolean);

    var targetText = rule.matchField === 'Subject Contains' ? subject : sender;
    var matched = patterns.some(function(pat) {
      if (rule.matchOperator === 'EQUALS') {
        return targetText === pat || targetText.indexOf('<' + pat + '>') !== -1;
      }
      return targetText.indexOf(pat) !== -1;
    });

    if (matched) {
      return rule;
    }
  }
  return null;
}

/**
 * Calls Gemini Decisions API (gemini-decision-1) with 0 output tokens via SparkCore.callDecisionsAPI.
 */
function callGeminiDecisionsApi(emailText, apiKey) {
  var questions = {
    gtd_state: {
      type: 'choice',
      instructions: 'Classify this email into the single best GTD state.',
      criteria: {
        next_action: 'Requires discrete action or email reply from Wryen.',
        waiting_for: 'Counterparty owes response; Wryen is blocked.',
        scheduled: 'Tied to specific event, date, or explicit deferred timestamp.',
        someday: 'Informational, long-range idea, or non-urgent reading material.',
        done: 'No further action required, informational receipts, automated notices.'
      }
    },
    requires_calendar_event: {
      type: 'noul',
      instructions: 'Contains a concrete calendar meeting or fixed-time event requiring a calendar invite.'
    },
    requires_google_task: {
      type: 'noul',
      instructions: 'Requires a discrete actionable tracking item created in Google Tasks.'
    }
  };

  var res = SparkCore.callDecisionsAPI(emailText, questions, apiKey);
  if (!res || !res.ok) {
    var detail = (res && res.reason) ? res.reason : 'UNKNOWN';
    var statusOrReason = (res && res.status !== undefined) ? res.status : detail;
    var msg = (statusOrReason === detail)
      ? 'Decisions API failed [' + statusOrReason + ']'
      : 'Decisions API failed [' + statusOrReason + ']: ' + detail;
    throw new Error(msg);
  }

  var answers = res.results || {};
  var gtdAns = answers.gtd_state || {};
  var calAns = answers.requires_calendar_event || {};
  var taskAns = answers.requires_google_task || {};
  var usage = res.usage || {};

  return {
    latencyMs: typeof res.latencyMs === 'number' ? res.latencyMs : 0,
    gtd_state: gtdAns.choice || 'next_action',
    confidence: typeof gtdAns.confidence === 'number' ? gtdAns.confidence : 0,
    probabilities: gtdAns.probabilities || {},
    requires_calendar_event: typeof calAns.noul === 'number' ? calAns.noul >= 0.5 : false,
    requires_google_task: typeof taskAns.noul === 'number' ? taskAns.noul >= 0.5 : false,
    inputTokens: typeof usage.total_input_tokens === 'number' ? usage.total_input_tokens : 0,
    outputTokens: typeof usage.total_output_tokens === 'number' ? usage.total_output_tokens : 0
  };
}

/**
 * Processes a single inbox thread through Tier 1 -> Tier 2 Decisions API.
 */
function processInboxThread_(thread, rules, apiKey, configMap, preloadedMessages, labelCache) {
  var messages = preloadedMessages || (GmailApp.getMessagesForThreads([thread])[0] || []);
  var latest = messages[messages.length - 1];
  var threadId = thread.getId();
  var subject = latest.getSubject();
  var sender = latest.getFrom();
  var nowIso = new Date().toISOString();

  var matchedRule = matchSenderRule(latest, rules);
  if (matchedRule) {
    if (matchedRule.applyLabel) {
      applyExclusiveGtdLabel(thread, matchedRule.targetState, labelCache);
      if (matchedRule.notes.indexOf('Label_113') !== -1 || matchedRule.notes.indexOf('references/pending') !== -1) {
        var pendingLabel = getCachedGtdLabel_(GTD_CONFIG.REF_LABELS.PENDING, labelCache);
        if (pendingLabel) thread.addLabel(pendingLabel);
        ensureGtdTaskForThread(threadId, 'Reference Request: ' + subject, null, 'Matched ' + matchedRule.ruleId);
      }
    }
    if (matchedRule.autoArchive) {
      thread.moveToArchive();
    }
    return {
      executionRow: [
        nowIso,
        threadId,
        SparkCore.SheetKit.sanitizeCellValue(subject),
        SparkCore.SheetKit.sanitizeCellValue(sender),
        'Tier1_Deterministic',
        'N/A',
        '{}',
        1.0,
        matchedRule.targetState,
        'Rule ' + matchedRule.ruleId,
        0,
        0,
        0
      ],
      transitionRow: [
        nowIso,
        threadId,
        SparkCore.SheetKit.sanitizeCellValue(subject),
        'Inbox',
        matchedRule.targetState,
        'Tier1_Deterministic (' + matchedRule.ruleId + ')',
        'Auto-Triaged (Tier 1)'
      ]
    };
  }

  if (!apiKey) return null;

  var emailText = 'From: ' + sender + '\nSubject: ' + subject + '\n\n' + String(latest.getPlainBody() || '').slice(0, 2000);
  var decision = callGeminiDecisionsApi(emailText, apiKey);
  var stateMap = {
    next_action: 'GTD/Next-Action',
    waiting_for: 'GTD/Waiting-For',
    scheduled: 'GTD/Scheduled',
    someday: 'GTD/Someday',
    done: 'GTD/Done'
  };
  var targetState = stateMap[decision.gtd_state] || 'GTD/Next-Action';
  var threshold = parseFloat(configMap.CONFIDENCE_THRESHOLD || String(GTD_CONFIG.CONFIDENCE_THRESHOLD));
  var needsFallback = decision.confidence < threshold || decision.requires_calendar_event || decision.requires_google_task;
  var tier = needsFallback ? 'Extraction_Fallback' : 'Decisions_API';
  var modelUsed = 'gemini-decision-1';
  var fallback = null;
  var inputTokens = 0;
  var outputTokens = 0;

  if (needsFallback) {
    fallback = callGeminiExtractionFallback_(emailText, apiKey, configMap.EXTRACTION_MODEL || null);
    if (fallback) {
      modelUsed = fallback.model;
      inputTokens = fallback.inputTokens || 0;
      outputTokens = fallback.outputTokens || 0;
      if (fallback.gtd_state && stateMap[fallback.gtd_state]) {
        targetState = stateMap[fallback.gtd_state];
      }
    }
  }

  applyExclusiveGtdLabel(thread, targetState, labelCache);
  if (decision.requires_google_task || (fallback && fallback.requires_google_task)) {
    var taskTitle = (fallback && fallback.task_title) || subject;
    ensureGtdTaskForThread(threadId, taskTitle, null, 'From: ' + sender);
  }
  if (decision.requires_calendar_event || (fallback && fallback.requires_calendar_event)) {
    var eventTitle = (fallback && fallback.event_title) || subject;
    var eventStart = (fallback && fallback.event_start) || null;
    var eventEnd = (fallback && fallback.event_end) || null;
    ensureGtdCalendarEventForThread(threadId, eventTitle, eventStart, eventEnd, 'From: ' + sender);
  }
  if (String(configMap.AUTO_ARCHIVE_MATCHED || 'TRUE').toUpperCase() === 'TRUE') {
    thread.moveToArchive();
  }

  return {
    executionRow: [
      nowIso,
      threadId,
      SparkCore.SheetKit.sanitizeCellValue(subject),
      SparkCore.SheetKit.sanitizeCellValue(sender),
      tier,
      modelUsed,
      JSON.stringify(decision.probabilities),
      decision.confidence,
      targetState,
      'Labeled ' + targetState,
      inputTokens,
      outputTokens,
      decision.latencyMs
    ],
    transitionRow: [
      nowIso,
      threadId,
      SparkCore.SheetKit.sanitizeCellValue(subject),
      'Inbox',
      targetState,
      tier + ' (' + modelUsed + ')',
      'Auto-Triaged (' + tier + ')'
    ]
  };
}

/**
 * Tier 2 fallback: delegates structured JSON extraction to SparkCore.GeminiFleet's
 * dynamic model ladder (Flash-first discovery, 429 daily quota tracking & failover).
 */
function callGeminiExtractionFallback_(emailText, apiKey, explicitModel) {
  var prompt =
    'Extract GTD triage JSON with keys: gtd_state (next_action|waiting_for|scheduled|someday|done), ' +
    'requires_google_task (boolean), requires_calendar_event (boolean), task_title (string|null), ' +
    'event_title (string|null), event_start (ISO string|null), event_end (ISO string|null).\n\n' +
    emailText;

  try {
    if (typeof SparkCore === 'undefined' || !SparkCore.GeminiFleet || typeof SparkCore.GeminiFleet.callGeminiAPI !== 'function') {
      Logger.log('[WARN] SparkCore.GeminiFleet.callGeminiAPI unavailable for extraction fallback.');
      return null;
    }
    var payload = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.0 }
    };
    var parsed = SparkCore.GeminiFleet.callGeminiAPI(payload, apiKey, explicitModel || null);
    if (!parsed || typeof parsed !== 'object') return null;
    parsed.model = parsed._modelUsed || explicitModel || 'dynamic-ladder';
    return parsed;
  } catch (err) {
    Logger.log('[WARN] Gemini extraction fallback failed: ' + err.message);
    return null;
  }
}

/**
 * Idempotently creates a Google Calendar event keyed by extendedProperties.private.gtdThreadId.
 */
function ensureGtdCalendarEventForThread(threadId, summary, startIso, endIso, description) {
  if (!threadId || typeof Calendar === 'undefined' || !Calendar.Events) return null;
  try {
    var existing = Calendar.Events.list('primary', {
      privateExtendedProperty: 'gtdThreadId=' + threadId,
      singleEvents: false,
      maxResults: 5
    });
    if (existing && existing.items && existing.items.length > 0) {
      return existing.items[0];
    }
    var startDate = startIso ? new Date(startIso) : new Date(Date.now() + 24 * 60 * 60 * 1000);
    var endDate = endIso ? new Date(endIso) : new Date(startDate.getTime() + 30 * 60 * 1000);
    return Calendar.Events.insert({
      summary: summary || 'GTD Scheduled Item',
      description: (description ? description + '\n' : '') + '[GTD-Thread: ' + threadId + ']',
      start: { dateTime: startDate.toISOString() },
      end: { dateTime: endDate.toISOString() },
      extendedProperties: { private: { gtdThreadId: String(threadId) } }
    }, 'primary');
  } catch (err) {
    Logger.log('[WARN] ensureGtdCalendarEventForThread failed for ' + threadId + ': ' + err.message);
    return null;
  }
}

function getCompletedGtdTaskThreadIds_() {
  var completed = new Set();
  var items = (Tasks.Tasks.list('@default', {
    showCompleted: true,
    showHidden: true
  }).items || []);

  for (var i = 0; i < items.length; i++) {
    var task = items[i];
    if (task.status !== 'completed' || !task.notes) continue;
    var match = task.notes.match(/\[GTD-Thread:\s*([^\]]+)\]/);
    if (match && match[1]) {
      completed.add(match[1].trim());
    }
  }
  return completed;
}

function readSystemConfig_(ss) {
  var sheet = ss.getSheetByName('System_Config');
  var map = {};
  if (!sheet) return map;
  var rows = sheet.getDataRange().getValues();
  for (var i = 0; i < rows.length; i++) {
    if (rows[i][0]) {
      map[String(rows[i][0]).trim()] = String(rows[i][1] || '').trim();
    }
  }
  return map;
}

function getIsoWeekKey_(date) {
  var d = date ? new Date(date.getTime()) : new Date();
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  var yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  var weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return d.getUTCFullYear() + '-W' + (weekNo < 10 ? '0' : '') + weekNo;
}

function ensureWeeklyLogSheet(ss, configMap) {
  var weekKey = getIsoWeekKey_(new Date());
  var sheetId = configMap.CURRENT_WEEK_LOG_SHEET_ID;
  var configWeek = configMap.CURRENT_WEEK_ID;
  if (sheetId && (!configWeek || configWeek === weekKey)) {
    return SpreadsheetApp.openById(sheetId);
  }

  var registry = ss.getSheetByName('Weekly_Log_Registry');
  if (registry && registry.getLastRow() > 1) {
    var regRows = registry.getRange(2, 1, registry.getLastRow() - 1, 3).getValues();
    for (var i = 0; i < regRows.length; i++) {
      if (String(regRows[i][0] || '').trim() === weekKey && regRows[i][2]) {
        var existingId = String(regRows[i][2]).trim();
        configMap.CURRENT_WEEK_LOG_SHEET_ID = existingId;
        configMap.CURRENT_WEEK_ID = weekKey;
        return SpreadsheetApp.openById(existingId);
      }
    }
  }

  if (!GTD_CONFIG.LOGS_FOLDER_ID || typeof DriveApp === 'undefined') return null;

  var logName = 'GTD_Log_' + weekKey;
  var logSs = SpreadsheetApp.create(logName);
  var tabSpecs = [
    ['Execution_Log', [
      'Timestamp', 'Thread ID', 'Subject', 'Sender', 'Tier', 'Model',
      'Probabilities', 'Confidence', 'Target State', 'Action',
      'Input Tokens', 'Output Tokens', 'Latency Ms'
    ]],
    ['State_Transitions', ['Timestamp', 'Thread ID', 'Subject', 'From', 'To', 'Reason', 'Outcome']]
  ];
  for (var t = 0; t < tabSpecs.length; t++) {
    var tabName = tabSpecs[t][0];
    var headers = tabSpecs[t][1];
    var tab = logSs.getSheetByName(tabName) || logSs.insertSheet(tabName);
    if (tab.getLastRow() === 0) {
      SparkCore.SheetKit.batchAppendRows(tab, [headers]);
    }
  }

  try {
    var file = DriveApp.getFileById(logSs.getId());
    var folder = DriveApp.getFolderById(GTD_CONFIG.LOGS_FOLDER_ID);
    file.moveTo(folder);
  } catch (err) {
    Logger.log('[WARN] Could not move weekly log into LOGS_FOLDER_ID: ' + err.message);
  }

  if (registry) {
    SparkCore.SheetKit.batchAppendRows(registry, [[
      weekKey,
      logName,
      logSs.getId(),
      logSs.getUrl(),
      new Date().toISOString()
    ]]);
  }
  configMap.CURRENT_WEEK_LOG_SHEET_ID = logSs.getId();
  configMap.CURRENT_WEEK_ID = weekKey;
  upsertSystemConfigKey_(ss, 'CURRENT_WEEK_LOG_SHEET_ID', logSs.getId());
  upsertSystemConfigKey_(ss, 'CURRENT_WEEK_ID', weekKey);
  return logSs;
}

function upsertSystemConfigKey_(ss, key, value) {
  var sheet = ss && ss.getSheetByName ? ss.getSheetByName('System_Config') : null;
  if (!sheet || !sheet.getDataRange) return;
  var rows = sheet.getDataRange().getValues();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === key) {
      sheet.getRange(i + 1, 2).setValue(value);
      return;
    }
  }
  SparkCore.SheetKit.batchAppendRows(sheet, [[key, value]]);
}

/**
 * Parses a raw RFC-5322 From header into normalized lowercase email and display name.
 */
function parseSenderAddress(fromHeader) {
  var raw = String(fromHeader || '').trim();
  if (!raw) return { email: '', name: '' };

  var angleMatch = raw.match(/^(.*?)<([^>]+)>/);
  if (angleMatch) {
    var name = String(angleMatch[1] || '').replace(/^["'\s]+|["'\s]+$/g, '');
    var email = String(angleMatch[2] || '').trim().toLowerCase();
    return { email: email, name: name || email };
  }

  var plainEmail = raw.replace(/^["'\s]+|["'\s]+$/g, '').toLowerCase();
  return { email: plainEmail, name: plainEmail };
}

/**
 * Classifies RFC-2369 / RFC-8058 List-Unsubscribe headers.
 * Returns null if the message is not a subscription email.
 */
function classifyListUnsubscribe(listUnsubHeader, listUnsubPostHeader) {
  var unsub = String(listUnsubHeader || '').trim();
  if (!unsub) return null;

  var unsubPost = String(listUnsubPostHeader || '').trim();
  var hasHttp = /https?:\/\//i.test(unsub);
  var hasMailto = /mailto:/i.test(unsub);

  if (hasHttp && /List-Unsubscribe\s*=\s*One-Click/i.test(unsubPost)) {
    return 'One-Click POST';
  }
  if (hasHttp) return 'URL';
  if (hasMailto) return 'Mailto';
  return null;
}

/**
 * Deterministic zero-token subscription category classifier.
 */
function classifySubscriptionCategory(senderEmail, senderName, subject, labelNames) {
  var labels = (labelNames || []).map(function(l) { return String(l).toLowerCase(); });
  if (labels.some(function(l) { return l.indexOf('promotions') !== -1; })) return 'Promotions / Marketing';
  if (labels.some(function(l) { return l.indexOf('social') !== -1; })) return 'Social / Community';
  if (labels.some(function(l) { return l.indexOf('forums') !== -1; })) return 'Forums / Groups';

  var combined = (String(senderEmail || '') + ' ' + String(senderName || '') + ' ' + String(subject || '')).toLowerCase();
  if (/(newsletter|digest|substack|beehiiv|medium\.com|briefing|roundup|weekly)/.test(combined)) {
    return 'Newsletter';
  }
  if (/(promo|sale|deal|% off|discount|offer|marketing|shop|store|coupon)/.test(combined)) {
    return 'Promotions / Marketing';
  }
  if (/(notification|alert|noreply|no-reply|updates|activity|status)/.test(combined)) {
    return 'Notifications / Updates';
  }
  return 'Subscription';
}

/**
 * Reads existing Subscription_Audit rows (starting below header row 6) for deduplication.
 */
function loadExistingSubscriptionIndex_(sheet) {
  var startRow = GTD_CONFIG.SUBSCRIPTION_HEADER_ROW + 1;
  var lastRow = sheet.getLastRow();
  var byEmail = {};
  var highestDataRow = GTD_CONFIG.SUBSCRIPTION_HEADER_ROW;

  if (lastRow < startRow) {
    return { byEmail: byEmail, nextAppendRow: startRow };
  }

  var numRows = lastRow - startRow + 1;
  var values = sheet.getRange(startRow, 1, numRows, 14).getValues();
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var email = String(row[0] || '').trim().toLowerCase();
    if (!email) continue;
    var sheetRow = startRow + i;
    highestDataRow = sheetRow;
    byEmail[email] = {
      rowIndex: sheetRow,
      firstSeen: row[9] || '',
      decision: String(row[11] || 'Pending').trim() || 'Pending',
      decisionDate: row[12] || '',
      notes: String(row[13] || '')
    };
  }

  return { byEmail: byEmail, nextAppendRow: highestDataRow + 1 };
}

/**
 * Writes new Subscription_Audit rows via SparkCore.SheetKit.batchAppendRows.
 */
function appendSubscriptionAuditRows_(sheet, startRow, rows) {
  if (!rows || rows.length === 0) return 0;
  return SparkCore.SheetKit.batchAppendRows(sheet, rows);
}

/**
 * Applies in-place Subscription_Audit row updates with a single batched write.
 * Re-reads the spanned block (values + formulas) immediately before writing so rows that
 * are not being updated keep their current contents (including any formulas or edits
 * made while the scan ran), then writes the merged block back with one setValues().
 *
 * getValues() drops the leading apostrophe that SheetKit.sanitizeCellValue() adds, so a
 * stored subject like '=IMPORTXML(...) reads back as =IMPORTXML(...) and would become a live
 * formula if written back as-is. Every non-formula cell read back from rows that are not
 * being updated is therefore passed through sanitizeCellValue() again before the write.
 *
 * @param {Sheet} sheet - Subscription_Audit sheet
 * @param {Array<{rowIndex: number, values: Array<*>}>} updates - 1-based rows and 14-column values
 * @returns {number} Number of rows updated
 */
function writeSubscriptionAuditUpdates_(sheet, updates) {
  if (!updates || updates.length === 0) return 0;
  var sorted = updates.slice().sort(function(a, b) { return a.rowIndex - b.rowIndex; });
  var firstRow = sorted[0].rowIndex;
  var lastRow = sorted[sorted.length - 1].rowIndex;
  var range = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, 14);
  var block = range.getValues();
  var formulas = range.getFormulas();

  for (var r = 0; r < block.length; r++) {
    for (var c = 0; c < block[r].length; c++) {
      if (formulas[r] && formulas[r][c]) {
        block[r][c] = formulas[r][c];
      } else {
        block[r][c] = SparkCore.SheetKit.sanitizeCellValue(block[r][c]);
      }
    }
  }
  for (var i = 0; i < sorted.length; i++) {
    block[sorted[i].rowIndex - firstRow] = sorted[i].values;
  }

  range.setValues(block);
  return sorted.length;
}

/**
 * Shared deep runner for weekly Gmail audit scanners.
 * Encapsulates the SYSTEM_STATE_MACHINE PAUSED gate, Control Plane tab check,
 * paginated GmailApp.search + getMessagesForThreads loop with 4-minute execution
 * budget, thread-ID deduplication, optional fallback query on cap, sorted upsert,
 * batched updates/appends, fail-soft Run_Telemetry logging, and task alerts.
 */
function runWeeklyAudit_(policy) {
  var runTimestamp = new Date().toISOString();
  var budget = SparkCore.Harness.createExecutionBudget(GTD_CONFIG.MAX_RUN_TIME_MS);
  var auditSheet = null;
  var scannedThreads = 0;

  try {
    var ss = SpreadsheetApp.openById(GTD_CONFIG.CONTROL_PLANE_ID);
    var configMap = readSystemConfig_(ss);
    if (String(configMap.SYSTEM_STATE_MACHINE || 'ACTIVE').toUpperCase() !== 'ACTIVE') {
      Logger.log('[INFO] GTD State Machine is paused via System_Config; skipping ' + policy.title.toLowerCase() + '.');
      logRunTelemetry_({
        runTimestamp: runTimestamp,
        status: 'PAUSED',
        outputLink: auditSheetLink_(null),
        summary: policy.title + ' skipped: SYSTEM_STATE_MACHINE is not ACTIVE.'
      });
      return { status: 'PAUSED' };
    }

    auditSheet = ss.getSheetByName(policy.tabName);
    if (!auditSheet) {
      throw new Error('Missing tab: ' + policy.tabName);
    }

    var rules = loadSenderRules(ss);
    var existing = policy.loadExisting(auditSheet);
    var todayStr = Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd');
    var skipSet = new Set(policy.skipDecisions);
    var ctx = {
      rules: rules,
      existing: existing,
      todayStr: todayStr,
      skipSet: skipSet,
      aggregates: {}
    };

    var budgetExpired = false;
    var seenThreadIds = {};
    var queries = ['newer_than:7d -in:spam -in:trash'];

    for (var qIdx = 0; qIdx < queries.length && !budgetExpired; qIdx++) {
      var query = queries[qIdx];

      for (var offset = 0; offset < policy.scanMaxThreads; offset += policy.scanBatchSize) {
        if (isBudgetExpired_(budget)) {
          budgetExpired = true;
          Logger.log('[BUDGET] ' + policy.title + ' budget reached at offset ' + offset);
          break;
        }

        var pageSize = Math.min(policy.scanBatchSize, policy.scanMaxThreads - offset);
        var threads = GmailApp.search(query, offset, pageSize);
        if (!threads || threads.length === 0) break;
        // One batched Gmail RPC per page instead of thread.getMessages() per thread.
        var messagesByThread = GmailApp.getMessagesForThreads(threads) || [];

        for (var t = 0; t < threads.length; t++) {
          if (isBudgetExpired_(budget)) {
            budgetExpired = true;
            Logger.log('[BUDGET] ' + policy.title + ' budget reached after ' + scannedThreads + ' threads');
            break;
          }
          var thread = threads[t];
          var threadId = (thread && typeof thread.getId === 'function') ? thread.getId() : '';
          if (threadId && seenThreadIds[threadId]) continue;
          if (threadId) seenThreadIds[threadId] = true;

          scannedThreads++;
          var labelNames = (thread.getLabels ? thread.getLabels() : []).map(function(l) {
            return l.getName();
          });
          var messages = messagesByThread[t] || [];

          for (var m = 0; m < messages.length; m++) {
            policy.processMessage(messages[m], labelNames, ctx);
          }
        }

        if (budgetExpired || threads.length < pageSize) break;
        if (qIdx === 0 && policy.fallbackQuery && offset + pageSize >= policy.scanMaxThreads) {
          queries.push(policy.fallbackQuery);
        }
      }
    }

    var upsertResult = policy.buildUpserts(ctx);
    writeSubscriptionAuditUpdates_(auditSheet, upsertResult.rowUpdates);
    if (upsertResult.newRows.length > 0) {
      SparkCore.SheetKit.batchAppendRows(auditSheet, upsertResult.newRows);
    }

    var finalized = policy.finalize(upsertResult, scannedThreads, budgetExpired);
    Logger.log('[' + policy.logTag + '] ' + JSON.stringify(finalized.summary));
    logRunTelemetry_({
      runTimestamp: runTimestamp,
      status: budgetExpired ? 'PARTIAL' : 'SUCCESS',
      itemsProcessed: scannedThreads,
      itemsQueued: finalized.itemsQueued,
      outputLink: auditSheetLink_(auditSheet),
      summary: finalized.telemetrySummary
    });
    return finalized.summary;
  } catch (err) {
    var errMessage = String(err && err.message ? err.message : err);
    SparkCore.Harness.createTaskAlert(policy.alertTitle, errMessage);
    logRunTelemetry_({
      runTimestamp: runTimestamp,
      status: 'FAILED',
      itemsProcessed: scannedThreads,
      errors: errMessage.slice(0, 500),
      outputLink: auditSheetLink_(auditSheet),
      summary: policy.title + ' failed after scanning ' + scannedThreads + ' threads.'
    });
    throw err;
  }
}

/**
 * Tier 1 zero-token weekly subscription audit scanner (Fridays ~3:00 PM EST).
 * Scans the past 7 days for List-Unsubscribe headers, cross-references Sender_Rules,
 * skips Keep/Unsubscribed/Filter Promoted senders, and upserts Pending rows into
 * GTD_Control_Plane -> Subscription_Audit for the Friday 4:00 PM Tier 2 chat report.
 */
function runWeeklySubscriptionAudit() {
  return SparkCore.Harness.withScriptLock(runWeeklySubscriptionAudit_, {
    contextName: 'GTD State Machine runWeeklySubscriptionAudit',
    fallbackValue: { status: 'LOCKED' }
  });
}

function runWeeklySubscriptionAudit_() {
  return runWeeklyAudit_({
    title: 'Subscription audit',
    logTag: 'SUBSCRIPTION_AUDIT',
    tabName: GTD_CONFIG.SUBSCRIPTION_AUDIT_TAB,
    scanBatchSize: GTD_CONFIG.SUBSCRIPTION_SCAN_BATCH_SIZE,
    scanMaxThreads: GTD_CONFIG.SUBSCRIPTION_SCAN_MAX_THREADS,
    skipDecisions: GTD_CONFIG.SUBSCRIPTION_SKIP_DECISIONS,
    alertTitle: 'URGENT: GTD Subscription Audit Failure',
    loadExisting: loadExistingSubscriptionIndex_,
    processMessage: function(msg, labelNames, ctx) {
      var listUnsub = typeof msg.getHeader === 'function' ? msg.getHeader('List-Unsubscribe') : '';
      var listUnsubPost = typeof msg.getHeader === 'function' ? msg.getHeader('List-Unsubscribe-Post') : '';
      var unsubType = classifyListUnsubscribe(listUnsub, listUnsubPost);
      if (!unsubType) return;

      var parsedSender = parseSenderAddress(msg.getFrom());
      if (!parsedSender.email) return;

      var existingEntry = ctx.existing.byEmail[parsedSender.email];
      if (existingEntry && ctx.skipSet.has(existingEntry.decision)) {
        if (!ctx.aggregates[parsedSender.email]) {
          ctx.aggregates[parsedSender.email] = { skipped: true };
        }
        return;
      }

      var msgDate = typeof msg.getDate === 'function' ? msg.getDate() : new Date();
      var msgSubject = String(msg.getSubject() || '');
      var isUnread = typeof msg.isUnread === 'function' ? Boolean(msg.isUnread()) : false;
      var matchedRule = matchSenderRule(msg, ctx.rules);
      var ruleMatchLabel = matchedRule ? (matchedRule.ruleId + ' (' + matchedRule.ruleName + ')') : 'None';

      if (!ctx.aggregates[parsedSender.email]) {
        ctx.aggregates[parsedSender.email] = {
          skipped: false,
          email: parsedSender.email,
          name: parsedSender.name,
          category: classifySubscriptionCategory(parsedSender.email, parsedSender.name, msgSubject, labelNames),
          emailCount: 0,
          unreadCount: 0,
          latestSubject: msgSubject,
          latestDateMs: msgDate.getTime(),
          listUnsubType: unsubType,
          senderRulesMatch: ruleMatchLabel
        };
      }

      var agg = ctx.aggregates[parsedSender.email];
      agg.emailCount++;
      if (isUnread) agg.unreadCount++;

      if (msgDate.getTime() >= agg.latestDateMs) {
        agg.latestDateMs = msgDate.getTime();
        agg.latestSubject = msgSubject;
        agg.listUnsubType = unsubType;
      }
      if (agg.senderRulesMatch === 'None' && ruleMatchLabel !== 'None') {
        agg.senderRulesMatch = ruleMatchLabel;
      }
    },
    buildUpserts: function(ctx) {
      var inserted = 0;
      var updated = 0;
      var skipped = 0;
      var pendingQueued = 0;
      var ruleFlagged = 0;
      var newRows = [];
      var rowUpdates = [];
      var emails = Object.keys(ctx.aggregates).sort();

      for (var e = 0; e < emails.length; e++) {
        var emailKey = emails[e];
        var record = ctx.aggregates[emailKey];
        if (record.skipped) {
          skipped++;
          continue;
        }

        var unreadRate = record.emailCount > 0 ? (record.unreadCount / record.emailCount) : 0;
        var prev = ctx.existing.byEmail[emailKey];
        if (!prev || prev.decision === 'Pending') pendingQueued++;
        if (record.senderRulesMatch !== 'None') ruleFlagged++;

        var baseCols = [
          SparkCore.SheetKit.sanitizeCellValue(record.email),
          SparkCore.SheetKit.sanitizeCellValue(record.name),
          record.category,
          record.emailCount,
          record.unreadCount,
          unreadRate,
          SparkCore.SheetKit.sanitizeCellValue(record.latestSubject),
          record.listUnsubType,
          record.senderRulesMatch
        ];
        if (prev) {
          rowUpdates.push({
            rowIndex: prev.rowIndex,
            values: baseCols.concat([
              prev.firstSeen || ctx.todayStr,
              ctx.todayStr,
              prev.decision,
              prev.decisionDate,
              prev.notes
            ])
          });
          updated++;
        } else {
          newRows.push(baseCols.concat([ctx.todayStr, ctx.todayStr, 'Pending', '', '']));
          inserted++;
        }
      }

      return {
        inserted: inserted,
        updated: updated,
        skipped: skipped,
        pendingQueued: pendingQueued,
        ruleFlagged: ruleFlagged,
        newRows: newRows,
        rowUpdates: rowUpdates
      };
    },
    finalize: function(r, scannedThreads, budgetExpired) {
      var summary = {
        status: 'SUCCESS',
        scannedThreads: scannedThreads,
        detectedSenders: r.inserted + r.updated + r.skipped,
        inserted: r.inserted,
        updated: r.updated,
        skipped: r.skipped,
        pendingQueued: r.pendingQueued,
        ruleFlagged: r.ruleFlagged,
        budgetExpired: budgetExpired
      };
      return {
        summary: summary,
        itemsQueued: r.pendingQueued,
        telemetrySummary: 'Scanned ' + scannedThreads + ' threads; ' + summary.detectedSenders + ' subscription senders (' +
          r.inserted + ' inserted, ' + r.updated + ' updated, ' + r.skipped + ' skipped); ' +
          r.pendingQueued + ' Pending queued for review; ' + r.ruleFlagged + ' Sender_Rules matches' +
          (budgetExpired ? '; stopped early at execution budget.' : '.')
      };
    }
  });
}

/**
 * Extracts the first USD currency amount (e.g., "$19.99") from text, or empty string.
 */
function extractCurrencyAmount_(text) {
  var match = String(text || '').match(/\$\s?(\d{1,4}(?:,\d{3})*(?:\.\d{2})?)/);
  return match ? ('$' + match[1]) : '';
}

/**
 * Extracts a normalized billing cycle from subject/body text.
 */
function extractBillingCycle_(text) {
  var s = String(text || '').toLowerCase();
  if (/(annual|annually|yearly|per year|\/yr)/.test(s)) return 'Annual';
  if (/(monthly|per month|\/mo)/.test(s)) return 'Monthly';
  if (/(quarterly|every 3 months)/.test(s)) return 'Quarterly';
  if (/(weekly|per week|\/wk)/.test(s)) return 'Weekly';
  return 'Unknown';
}

/**
 * Deterministic zero-token paid subscription signal classifier.
 * Detects paid recurring billing receipts, renewal notices, upcoming charge alerts,
 * price increases, and expiring trials while excluding one-time retail orders,
 * shipping updates, bank/Zelle transfers, utility bills, and unpaid newsletters.
 */
function classifyPaidSubscriptionSignal_(subject, body, senderEmail, senderName) {
  var subj = String(subject || '');
  var snippet = String(body || '').slice(0, 1500);
  var combined = (subj + ' ' + snippet).toLowerCase();
  var senderText = (String(senderEmail || '') + ' ' + String(senderName || '')).toLowerCase();

  // Hard exclusions: shipping updates, bank/Zelle transfers, utility bills
  if (/(shipped|out for delivery|delivered|tracking number|shipment|in transit|delivery update)/.test(combined)) {
    return null;
  }
  if (/(zelle|wire transfer|ach transfer|direct deposit|bank transfer|funds transfer|venmo|cash app)/.test(combined + ' ' + senderText)) {
    return null;
  }
  if (/(electric bill|water bill|gas bill|utility bill|coned|pg&e|comcast|xfinity bill|internet bill|municipal utility)/.test(combined + ' ' + senderText)) {
    return null;
  }

  // Positive paid subscription signals (checked in priority order)
  var signal = null;
  if (/(price increase|new price|rate increase|price change|increasing from|will increase to|updated pricing|subscription price)/.test(combined)) {
    signal = 'Price Increase';
  } else if (/(trial (is )?ending|trial expires?|free trial.*end|ending soon.*trial|trial conversion|converted to paid)/.test(combined)) {
    signal = 'Trial Expiring';
  } else if (/(upcoming (charge|renewal|payment)|will (be )?renew|auto-?renew|renews on|renewal reminder|scheduled payment|upcoming billing)/.test(combined)) {
    signal = 'Upcoming Renewal';
  } else if (/(payment received|receipt for your|subscription receipt|monthly charge|annual charge|membership receipt|billing receipt|invoice for|your subscription.*charged|charged \$\d)/.test(combined)) {
    signal = 'Recurring Receipt';
  }

  if (!signal) {
    // One-time retail orders and unpaid newsletters without a recurring signal are excluded.
    return null;
  }

  // Exclude one-time retail orders that happen to say "receipt for your" without subscription context
  if (
    signal === 'Recurring Receipt' &&
    /(order confirmation|order #|your order has been placed|thank you for your order)/.test(combined) &&
    !/(subscription|membership|monthly|annual|yearly|recurring|auto-?renew|plan)/.test(combined)
  ) {
    return null;
  }

  return {
    signal: signal,
    amount: extractCurrencyAmount_(subj + ' ' + snippet),
    billingCycle: extractBillingCycle_(subj + ' ' + snippet)
  };
}

/**
 * Reads existing Paid_Subscription_Audit rows (starting below header row 6) for deduplication.
 */
function loadExistingPaidSubscriptionIndex_(sheet) {
  var startRow = GTD_CONFIG.PAID_SUBSCRIPTION_HEADER_ROW + 1;
  var lastRow = sheet.getLastRow();
  var byEmail = {};

  if (lastRow < startRow) {
    return { byEmail: byEmail };
  }

  var numRows = lastRow - startRow + 1;
  var values = sheet.getRange(startRow, 1, numRows, 14).getValues();
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var email = String(row[0] || '').trim().toLowerCase();
    if (!email) continue;
    byEmail[email] = {
      rowIndex: startRow + i,
      signal: String(row[2] || '').trim(),
      latestDate: String(row[7] || '').trim(),
      firstSeen: String(row[9] || '').trim(),
      decision: String(row[11] || 'Pending').trim() || 'Pending',
      decisionDate: String(row[12] || '').trim(),
      notes: String(row[13] || '')
    };
  }

  return { byEmail: byEmail };
}

/**
 * Returns true if a detected signal should re-surface a skipped (Keep/Canceled/Not a Subscription) row.
 * Price Increase always re-surfaces; Upcoming Renewal re-surfaces only when newer than the prior
 * decision date and latest recorded date.
 */
function shouldResurfacePaidSignal_(existingEntry, signal, msgDateStr, resurfaceSet) {
  if (!existingEntry || !resurfaceSet.has(signal)) return false;
  if (signal === 'Price Increase') return true;
  if (existingEntry.decisionDate && msgDateStr <= existingEntry.decisionDate) return false;
  if (existingEntry.latestDate && msgDateStr <= existingEntry.latestDate) return false;
  return true;
}

/**
 * Tier 1 zero-token weekly paid subscription audit scanner (Thursdays ~4:00 PM EST).
 * Performs a read-only Gmail scan over the past 7 days (including archived mail and
 * label:"financial receipts"), detects recurring billing signals, cross-references
 * Sender_Rules, deduplicates against Paid_Subscription_Audit, and appends new rows
 * safely via SparkCore.SheetKit.batchAppendRows.
 */
function runWeeklyPaidSubscriptionAudit() {
  return SparkCore.Harness.withScriptLock(runWeeklyPaidSubscriptionAudit_, {
    contextName: 'GTD State Machine runWeeklyPaidSubscriptionAudit',
    fallbackValue: { status: 'LOCKED' }
  });
}

function runWeeklyPaidSubscriptionAudit_() {
  var resurfaceSet = new Set(GTD_CONFIG.PAID_SUBSCRIPTION_RESURFACE_SIGNALS);

  return runWeeklyAudit_({
    title: 'Paid subscription audit',
    logTag: 'PAID_SUBSCRIPTION_AUDIT',
    tabName: GTD_CONFIG.PAID_SUBSCRIPTION_AUDIT_TAB,
    scanBatchSize: GTD_CONFIG.PAID_SUBSCRIPTION_SCAN_BATCH_SIZE,
    scanMaxThreads: GTD_CONFIG.PAID_SUBSCRIPTION_SCAN_MAX_THREADS,
    fallbackQuery: 'newer_than:7d -in:spam -in:trash label:"financial receipts"',
    skipDecisions: GTD_CONFIG.PAID_SUBSCRIPTION_SKIP_DECISIONS,
    alertTitle: 'URGENT: GTD Paid Subscription Audit Failure',
    loadExisting: loadExistingPaidSubscriptionIndex_,
    processMessage: function(msg, _labelNames, ctx) {
      var parsedSender = parseSenderAddress(msg.getFrom());
      if (!parsedSender.email) return;

      var msgSubject = String(msg.getSubject() || '');
      var msgBody = typeof msg.getPlainBody === 'function' ? String(msg.getPlainBody() || '') : '';
      var detected = classifyPaidSubscriptionSignal_(msgSubject, msgBody, parsedSender.email, parsedSender.name);
      if (!detected) return;

      var existingEntry = ctx.existing.byEmail[parsedSender.email];
      var msgDate = typeof msg.getDate === 'function' ? msg.getDate() : new Date();
      var msgDateStr = Utilities.formatDate(msgDate, 'America/New_York', 'yyyy-MM-dd');
      var matchedRule = matchSenderRule(msg, ctx.rules);
      var ruleMatchLabel = matchedRule ? (matchedRule.ruleId + ' (' + matchedRule.ruleName + ')') : 'None';
      var triggersResurface = Boolean(
        existingEntry &&
        ctx.skipSet.has(existingEntry.decision) &&
        shouldResurfacePaidSignal_(existingEntry, detected.signal, msgDateStr, resurfaceSet)
      );

      if (!ctx.aggregates[parsedSender.email]) {
        ctx.aggregates[parsedSender.email] = {
          resurfaced: false,
          email: parsedSender.email,
          name: parsedSender.name,
          signal: detected.signal,
          amount: detected.amount,
          billingCycle: detected.billingCycle,
          emailCount: 0,
          latestSubject: msgSubject,
          latestDateStr: msgDateStr,
          latestDateMs: msgDate.getTime(),
          senderRulesMatch: ruleMatchLabel
        };
      }

      var agg = ctx.aggregates[parsedSender.email];
      agg.emailCount++;
      if (msgDate.getTime() >= agg.latestDateMs) {
        agg.latestDateMs = msgDate.getTime();
        agg.latestDateStr = msgDateStr;
        agg.latestSubject = msgSubject;
        if (detected.amount) agg.amount = detected.amount;
        if (detected.billingCycle !== 'Unknown') agg.billingCycle = detected.billingCycle;
      }
      if (triggersResurface) {
        agg.signal = detected.signal;
        agg.resurfaced = true;
      }
      if (agg.senderRulesMatch === 'None' && ruleMatchLabel !== 'None') {
        agg.senderRulesMatch = ruleMatchLabel;
      }
    },
    buildUpserts: function(ctx) {
      var inserted = 0;
      var updated = 0;
      var skipped = 0;
      var resurfaced = 0;
      var newRows = [];
      var rowUpdates = [];
      var emails = Object.keys(ctx.aggregates).sort();

      function buildPaidBaseCols_(record) {
        return [
          SparkCore.SheetKit.sanitizeCellValue(record.email),
          SparkCore.SheetKit.sanitizeCellValue(record.name),
          SparkCore.SheetKit.sanitizeCellValue(record.signal),
          SparkCore.SheetKit.sanitizeCellValue(record.amount),
          SparkCore.SheetKit.sanitizeCellValue(record.billingCycle),
          record.emailCount,
          SparkCore.SheetKit.sanitizeCellValue(record.latestSubject),
          record.latestDateStr,
          SparkCore.SheetKit.sanitizeCellValue(record.senderRulesMatch)
        ];
      }

      for (var e = 0; e < emails.length; e++) {
        var emailKey = emails[e];
        var record = ctx.aggregates[emailKey];
        var prev = ctx.existing.byEmail[emailKey];

        if (prev && ctx.skipSet.has(prev.decision) && !record.resurfaced) {
          skipped++;
          continue;
        }

        if (prev) {
          var nextDecision = record.resurfaced ? 'Pending' : prev.decision;
          if (record.resurfaced) resurfaced++;
          rowUpdates.push({
            rowIndex: prev.rowIndex,
            values: buildPaidBaseCols_(record).concat([
              SparkCore.SheetKit.sanitizeCellValue(prev.firstSeen || ctx.todayStr),
              ctx.todayStr,
              SparkCore.SheetKit.sanitizeCellValue(nextDecision),
              SparkCore.SheetKit.sanitizeCellValue(record.resurfaced ? '' : prev.decisionDate),
              SparkCore.SheetKit.sanitizeCellValue(prev.notes)
            ])
          });
          updated++;
        } else {
          newRows.push(buildPaidBaseCols_(record).concat([ctx.todayStr, ctx.todayStr, 'Pending', '', '']));
          inserted++;
        }
      }

      return {
        inserted: inserted,
        updated: updated,
        skipped: skipped,
        resurfaced: resurfaced,
        newRows: newRows,
        rowUpdates: rowUpdates
      };
    },
    finalize: function(r, scannedThreads, budgetExpired) {
      var summary = {
        status: 'SUCCESS',
        scannedThreads: scannedThreads,
        detectedServices: r.inserted + r.updated + r.skipped,
        inserted: r.inserted,
        updated: r.updated,
        skipped: r.skipped,
        resurfaced: r.resurfaced,
        budgetExpired: budgetExpired
      };
      return {
        summary: summary,
        itemsQueued: r.inserted + r.resurfaced,
        telemetrySummary: 'Scanned ' + scannedThreads + ' threads; ' + summary.detectedServices +
          ' paid services (' + r.inserted + ' inserted, ' + r.updated + ' updated, ' +
          r.skipped + ' skipped, ' + r.resurfaced + ' resurfaced)' +
          (budgetExpired ? '; stopped early at execution budget.' : '.')
      };
    }
  });
}
```
