/**
 * GTD State Machine Automation (Code.gs)
 * Bound Spreadsheet: GTD_Control_Plane (1g8rKl7G2ruW5NEHtD7gGEOy64dhs1nmcCyvO7q7v-Yk)
 * Library Dependency: SparkCore
 */

const GTD_CONFIG = {
  CONTROL_PLANE_ID: '1g8rKl7G2ruW5NEHtD7gGEOy64dhs1nmcCyvO7q7v-Yk',
  LOGS_FOLDER_ID: '1Fzszn31Mb0rPRB-DS-BW2i501Bu_qk2g',
  CONFIDENCE_THRESHOLD: 0.85,
  BATCH_SIZE: 15,
  MAX_RUN_TIME_MS: 240000,
  STALE_DAYS: 3,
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
 * Installs recurring daily (8:45 AM) and weekly (Sunday 6:00 PM) triggers.
 */
function setupGtdTriggers() {
  SparkCore.Harness.installDailyTrigger('runDailyGtdTriage', 8, 45);
  SparkCore.Harness.installWeeklyTrigger('runWeeklyGtdAudit', ScriptApp.WeekDay.SUNDAY, 18);
  Logger.log('[SUCCESS] Installed GTD daily and weekly triggers.');
}

/**
 * Weekly self-review audit entry point (Sunday 6:00 PM).
 */
function runWeeklyGtdAudit() {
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
 * Pre-flight dry run validating GTD_Control_Plane tabs, labels, and API key.
 */
function testGtdDryRun() {
  const ss = SpreadsheetApp.openById(GTD_CONFIG.CONTROL_PLANE_ID);
  const requiredTabs = ['System_Config', 'State_Ledger', 'Sender_Rules', 'Weekly_Log_Registry'];
  const missingTabs = requiredTabs.filter(function(name) {
    return !ss.getSheetByName(name);
  });

  const missingLabels = GTD_CONFIG.GTD_LABELS
    .concat([GTD_CONFIG.REF_LABELS.PENDING, GTD_CONFIG.REF_LABELS.REVIEWED])
    .filter(function(labelName) {
      return !GmailApp.getUserLabelByName(labelName);
    });

  const apiKeyConfigured = Boolean(
    PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY')
  );

  const report = {
    ok: missingTabs.length === 0 && missingLabels.length === 0 && apiKeyConfigured,
    missingTabs: missingTabs,
    missingLabels: missingLabels,
    apiKeyConfigured: apiKeyConfigured
  };
  Logger.log('[DRY_RUN] ' + JSON.stringify(report));
  return report;
}

/**
 * Main daily entry point (8:45 AM).
 */
function runDailyGtdTriage() {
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
    const executionRows = [];
    const transitionRows = [];
    const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');

    for (var i = 0; i < threads.length; i++) {
      if (budget.isExpired()) {
        Logger.log('[BUDGET] Execution budget reached; exiting cleanly.');
        break;
      }
      var thread = threads[i];
      var result = processInboxThread_(thread, rules, apiKey, configMap);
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
 * Applies one GTD/* label while removing any other GTD/* labels (Check 2 mutual exclusion),
 * preserving cross-pipeline labels such as references/pending and references/reviewed.
 */
function applyExclusiveGtdLabel(thread, targetLabelName) {
  var targetLabel = GmailApp.getUserLabelByName(targetLabelName);
  if (!targetLabel) {
    throw new Error('Missing GTD label: ' + targetLabelName);
  }

  for (var i = 0; i < GTD_CONFIG.GTD_LABELS.length; i++) {
    var candidateName = GTD_CONFIG.GTD_LABELS[i];
    if (candidateName !== targetLabelName) {
      var otherLabel = GmailApp.getUserLabelByName(candidateName);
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
 * Calls Gemini Decisions API (gemini-decision-1) with 0 output tokens.
 */
function callGeminiDecisionsApi(emailText, apiKey) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-decision-1:decide?key=' + apiKey;
  var payload = {
    contents: [{ parts: [{ text: emailText }] }],
    decisionsConfig: {
      questions: {
        gtd_state: {
          choiceQuestion: {
            options: [
              { id: 'next_action', description: 'Requires discrete action or email reply from Wryen.' },
              { id: 'waiting_for', description: 'Counterparty owes response; Wryen is blocked.' },
              { id: 'scheduled', description: 'Tied to specific event, date, or explicit deferred timestamp.' },
              { id: 'someday', description: 'Informational, long-range idea, or non-urgent reading material.' },
              { id: 'done', description: 'No further action required, informational receipts, automated notices.' }
            ]
          }
        },
        requires_calendar_event: {
          noulQuestion: {
            description: 'Contains a concrete calendar meeting or fixed-time event requiring a calendar invite.'
          }
        },
        requires_google_task: {
          noulQuestion: {
            description: 'Requires a discrete actionable tracking item created in Google Tasks.'
          }
        }
      }
    }
  };

  var start = Date.now();
  var resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var latencyMs = Date.now() - start;
  var code = resp.getResponseCode();
  if (code !== 200) {
    throw new Error('Decisions API failed [' + code + ']: ' + resp.getContentText());
  }

  var parsed = JSON.parse(resp.getContentText());
  var dr = parsed.decisionsResult || {};
  return {
    latencyMs: latencyMs,
    gtd_state: dr.gtd_state ? dr.gtd_state.selectedOptionId : 'next_action',
    confidence: dr.gtd_state ? dr.gtd_state.confidence : 0,
    probabilities: dr.gtd_state ? dr.gtd_state.probabilities : {},
    requires_calendar_event: Boolean(dr.requires_calendar_event && dr.requires_calendar_event.answer === 'YES'),
    requires_google_task: Boolean(dr.requires_google_task && dr.requires_google_task.answer === 'YES')
  };
}

/**
 * Processes a single inbox thread through Tier 1 -> Tier 2 Decisions API.
 */
function processInboxThread_(thread, rules, apiKey, configMap) {
  var messages = thread.getMessages();
  var latest = messages[messages.length - 1];
  var threadId = thread.getId();
  var subject = latest.getSubject();
  var sender = latest.getFrom();
  var nowIso = new Date().toISOString();

  var matchedRule = matchSenderRule(latest, rules);
  if (matchedRule) {
    if (matchedRule.applyLabel) {
      applyExclusiveGtdLabel(thread, matchedRule.targetState);
      if (matchedRule.notes.indexOf('Label_113') !== -1 || matchedRule.notes.indexOf('references/pending') !== -1) {
        var pendingLabel = GmailApp.getUserLabelByName(GTD_CONFIG.REF_LABELS.PENDING);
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
  var tier = (decision.confidence < threshold || decision.requires_calendar_event || decision.requires_google_task)
    ? 'Extraction_Fallback'
    : 'Decisions_API';

  applyExclusiveGtdLabel(thread, targetState);
  if (decision.requires_google_task) {
    ensureGtdTaskForThread(threadId, subject, null, 'From: ' + sender);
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
      'gemini-decision-1',
      JSON.stringify(decision.probabilities),
      decision.confidence,
      targetState,
      'Labeled ' + targetState,
      0,
      0,
      decision.latencyMs
    ],
    transitionRow: [
      nowIso,
      threadId,
      SparkCore.SheetKit.sanitizeCellValue(subject),
      'Inbox',
      targetState,
      tier + ' (gemini-decision-1)',
      'Auto-Triaged (' + tier + ')'
    ]
  };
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

function ensureWeeklyLogSheet(ss, configMap) {
  var sheetId = configMap.CURRENT_WEEK_LOG_SHEET_ID;
  if (!sheetId) return null;
  return SpreadsheetApp.openById(sheetId);
}
