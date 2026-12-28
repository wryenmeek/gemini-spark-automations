/**
 * Harness.js — Execution Timer Budget Supervision, Error Dispatching & Chunked State Persistence
 * Part of SparkCore (Google Apps Script Shared Library)
 *
 * Prevents abrupt execution aborts at Google Apps Script's 6-minute (360s) ceiling,
 * provides granular runtime budgets (default: 4 minutes / 240s), dispatches
 * structured error notifications, and persists oversized JSON state safely across
 * PropertiesService chunks (`writeChunkedState`, `readChunkedState`, `clearChunkedState`).
 */

var Harness = (function() {
  const DEFAULT_MAX_RUNTIME_MS = 240000; // 4 minutes
  const DEFAULT_LOCK_TIMEOUT_MS = 1000;
  const DEFAULT_STATE_CHUNK_BYTES = 8000; // Safely under GAS PropertiesService 9KB per-property limit
  const CHUNKED_STATE_VERSION = 1;
  const CHUNK_KEY_SUFFIX = "__chunk_";
  const CONTROL_PLANE_SHEET_ID_KEY = "CONTROL_PLANE_SHEET_ID";
  const CONTROL_PLANE_CONFIG_TAB = "System_Config";
  const CONTROL_PLANE_TELEMETRY_TAB = "Run_Telemetry";
  const CONTROL_PLANE_STATE_KEY = "SYSTEM_STATE_MACHINE";

  function logWarn_(msg) {
    if (typeof Logger !== "undefined" && typeof Logger.log === "function") {
      Logger.log("[WARN] " + msg);
    }
  }

  function resolvePropertiesStore_(options) {
    if (options && options.properties) {
      return options.properties;
    }
    if (typeof PropertiesService !== "undefined" && typeof PropertiesService.getScriptProperties === "function") {
      return PropertiesService.getScriptProperties();
    }
    return null;
  }

  function normalizeStateKey_(key) {
    if (typeof key !== "string") return "";
    return key.trim();
  }

  function utf8CodePointBytes_(str, index) {
    const code = str.charCodeAt(index);
    if (code <= 0x7f) return 1;
    if (code <= 0x7ff) return 2;
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < str.length) {
      const next = str.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) return 4;
    }
    return 3;
  }

  function utf8ByteLength_(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; ) {
      const charBytes = utf8CodePointBytes_(str, i);
      bytes += charBytes;
      i += charBytes === 4 ? 2 : 1;
    }
    return bytes;
  }

  function splitUtf8Chunks_(str, maxBytes) {
    if (str.length === 0) {
      return { chunks: [""], totalBytes: 0 };
    }
    const chunks = [];
    let chunkStart = 0;
    let chunkBytes = 0;
    let totalBytes = 0;

    for (let i = 0; i < str.length; ) {
      const charBytes = utf8CodePointBytes_(str, i);

      if (chunkBytes > 0 && chunkBytes + charBytes > maxBytes) {
        chunks.push(str.slice(chunkStart, i));
        chunkStart = i;
        chunkBytes = 0;
      }

      chunkBytes += charBytes;
      totalBytes += charBytes;
      i += charBytes === 4 ? 2 : 1;
    }

    if (chunkStart < str.length) {
      chunks.push(str.slice(chunkStart));
    }

    return { chunks: chunks, totalBytes: totalBytes };
  }

  function fnv1aHex_(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return ("00000000" + (hash >>> 0).toString(16)).slice(-8);
  }

  function chunkPrefix_(cleanKey, gen) {
    if (typeof gen === "number" && Number.isFinite(gen) && gen >= 1 && Math.floor(gen) === gen) {
      return cleanKey + CHUNK_KEY_SUFFIX + "g" + gen + "_";
    }
    return cleanKey + CHUNK_KEY_SUFFIX;
  }

  function extractChunkGen_(cleanKey, propKey) {
    const basePrefix = cleanKey + CHUNK_KEY_SUFFIX;
    if (propKey.indexOf(basePrefix) !== 0) return null;
    const suffix = propKey.slice(basePrefix.length);
    const match = /^g(\d+)_(\d+)$/.exec(suffix);
    if (match) return parseInt(match[1], 10);
    if (/^\d+$/.test(suffix)) return 0;
    return null;
  }

  function parseChunkedManifest_(raw) {
    if (typeof raw !== "string" || !raw) return null;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.__spark_chunked_v !== CHUNKED_STATE_VERSION) return null;
    if (
      typeof parsed.chunks !== "number" ||
      !Number.isFinite(parsed.chunks) ||
      parsed.chunks < 1 ||
      Math.floor(parsed.chunks) !== parsed.chunks
    ) {
      return null;
    }
    if (
      parsed.gen !== undefined &&
      (typeof parsed.gen !== "number" ||
        !Number.isFinite(parsed.gen) ||
        parsed.gen < 1 ||
        Math.floor(parsed.gen) !== parsed.gen)
    ) {
      return null;
    }
    if (typeof parsed.checksum !== "string" || !parsed.checksum) return null;
    return parsed;
  }

  function inspectChunkedState_(props, cleanKey) {
    const hasGetAll = typeof props.getProperties === "function";
    const allProps = hasGetAll ? (props.getProperties() || {}) : null;
    const rawManifest = hasGetAll
      ? (Object.prototype.hasOwnProperty.call(allProps, cleanKey) ? allProps[cleanKey] : null)
      : props.getProperty(cleanKey);
    const manifest = parseChunkedManifest_(rawManifest);

    const seen = Object.create(null);
    let maxGen = (manifest && typeof manifest.gen === "number") ? manifest.gen : 0;
    if (manifest) {
      const manifestPrefix = chunkPrefix_(cleanKey, manifest.gen);
      for (let i = 0; i < manifest.chunks; i++) {
        seen[manifestPrefix + i] = true;
      }
    }
    if (allProps) {
      const keys = Object.keys(allProps);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const gen = extractChunkGen_(cleanKey, k);
        if (gen !== null) {
          seen[k] = true;
          if (gen > maxGen) maxGen = gen;
        }
      }
    }
    const chunkKeys = Object.keys(seen).sort();

    return {
      rawManifest: rawManifest,
      manifest: manifest,
      chunkKeys: chunkKeys,
      maxGen: maxGen
    };
  }

  /**
   * Persists a JSON-serializable state payload into PropertiesService using deterministic
   * UTF-8 byte-bounded chunks so payloads beyond GAS's 9KB per-property limit round-trip safely.
   * New chunks are written under a monotonic generation prefix and the manifest is swapped
   * atomically before previous-generation/orphaned chunks are deleted, so an interrupted write
   * leaves the previous state intact.
   *
   * @param {string} key - Logical state key (also stores the chunk manifest)
   * @param {*} value - JSON-serializable state payload
   * @param {Object} [options] - { properties?: Properties, chunkSizeBytes?: number }
   * @returns {Object} { ok, key, chunks, bytes, gen, clearedStaleChunks }
   */
  function writeChunkedState(key, value, options) {
    options = options || {};
    const cleanKey = normalizeStateKey_(key);
    if (!cleanKey) {
      throw new Error("writeChunkedState: key must be a non-empty string");
    }
    const props = resolvePropertiesStore_(options);
    if (!props) {
      throw new Error("writeChunkedState: PropertiesService is unavailable");
    }
    const chunkSizeBytes = typeof options.chunkSizeBytes === "number"
      ? options.chunkSizeBytes
      : DEFAULT_STATE_CHUNK_BYTES;
    if (
      !Number.isFinite(chunkSizeBytes) ||
      Math.floor(chunkSizeBytes) !== chunkSizeBytes ||
      chunkSizeBytes < 4
    ) {
      throw new Error("writeChunkedState: chunkSizeBytes must be an integer >= 4");
    }

    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") {
      throw new Error("writeChunkedState: value must be JSON-serializable");
    }

    const split = splitUtf8Chunks_(serialized, chunkSizeBytes);
    const existing = inspectChunkedState_(props, cleanKey);
    const existingKeys = existing.chunkKeys;
    const nextGen = existing.maxGen + 1;
    const newPrefix = chunkPrefix_(cleanKey, nextGen);

    if (split.chunks.length > 1 && typeof props.setProperties === "function") {
      const chunkBatch = {};
      for (let i = 0; i < split.chunks.length; i++) {
        chunkBatch[newPrefix + i] = split.chunks[i];
      }
      props.setProperties(chunkBatch, false);
    } else {
      for (let i = 0; i < split.chunks.length; i++) {
        props.setProperty(newPrefix + i, split.chunks[i]);
      }
    }

    const manifest = {
      __spark_chunked_v: CHUNKED_STATE_VERSION,
      gen: nextGen,
      chunks: split.chunks.length,
      bytes: split.totalBytes,
      checksum: fnv1aHex_(serialized),
      updatedAt: new Date().toISOString()
    };
    props.setProperty(cleanKey, JSON.stringify(manifest));

    let clearedStaleChunks = 0;
    for (let i = 0; i < existingKeys.length; i++) {
      props.deleteProperty(existingKeys[i]);
      clearedStaleChunks++;
    }

    return {
      ok: true,
      key: cleanKey,
      chunks: split.chunks.length,
      bytes: split.totalBytes,
      gen: nextGen,
      clearedStaleChunks: clearedStaleChunks
    };
  }

  /**
   * Reads and reassembles a chunked state payload from PropertiesService.
   * Supports both legacy unversioned chunk keys and generation-scoped keys.
   * Returns options.defaultValue (default: null) if absent, missing chunks, or corrupt.
   *
   * @param {string} key - Logical state key
   * @param {Object} [options] - { properties?: Properties, defaultValue?: * }
   * @returns {*} Parsed state payload or defaultValue
   */
  function readChunkedState(key, options) {
    options = options || {};
    const fallback = Object.prototype.hasOwnProperty.call(options, "defaultValue")
      ? options.defaultValue
      : null;
    const cleanKey = normalizeStateKey_(key);
    if (!cleanKey) return fallback;

    const props = resolvePropertiesStore_(options);
    if (!props) return fallback;

    const rawManifest = props.getProperty(cleanKey);
    if (rawManifest === null || rawManifest === undefined || rawManifest === "") {
      return fallback;
    }

    const manifest = parseChunkedManifest_(rawManifest);
    if (!manifest) {
      logWarn_("readChunkedState: corrupt or invalid manifest for key '" + cleanKey + "'");
      return fallback;
    }

    const prefix = chunkPrefix_(cleanKey, manifest.gen);
    const parts = [];
    const allProps = (manifest.chunks > 1 && typeof props.getProperties === "function")
      ? (props.getProperties() || {})
      : null;
    for (let i = 0; i < manifest.chunks; i++) {
      const chunkKey = prefix + i;
      const chunk = allProps
        ? (Object.prototype.hasOwnProperty.call(allProps, chunkKey) ? allProps[chunkKey] : null)
        : props.getProperty(chunkKey);
      if (typeof chunk !== "string") {
        logWarn_("readChunkedState: missing chunk " + i + " of " + manifest.chunks + " for key '" + cleanKey + "'");
        return fallback;
      }
      parts.push(chunk);
    }

    const serialized = parts.join("");
    if (fnv1aHex_(serialized) !== manifest.checksum) {
      logWarn_("readChunkedState: checksum mismatch for key '" + cleanKey + "'");
      return fallback;
    }
    if (typeof manifest.bytes === "number" && utf8ByteLength_(serialized) !== manifest.bytes) {
      logWarn_("readChunkedState: byte length mismatch for key '" + cleanKey + "'");
      return fallback;
    }

    try {
      return JSON.parse(serialized);
    } catch (err) {
      logWarn_("readChunkedState: failed to parse reassembled JSON for key '" + cleanKey + "': " + err.toString());
      return fallback;
    }
  }

  /**
   * Deletes a chunked state manifest and all associated chunk keys (legacy, generation-scoped, and orphaned).
   *
   * @param {string} key - Logical state key
   * @param {Object} [options] - { properties?: Properties }
   * @returns {Object} { ok, key, deletedKeys }
   */
  function clearChunkedState(key, options) {
    options = options || {};
    const cleanKey = normalizeStateKey_(key);
    if (!cleanKey) {
      throw new Error("clearChunkedState: key must be a non-empty string");
    }
    const props = resolvePropertiesStore_(options);
    if (!props) {
      return { ok: false, key: cleanKey, deletedKeys: 0 };
    }

    const existing = inspectChunkedState_(props, cleanKey);
    const rawManifest = existing.rawManifest;
    const chunkKeys = existing.chunkKeys;

    let deletedKeys = 0;
    for (let i = 0; i < chunkKeys.length; i++) {
      props.deleteProperty(chunkKeys[i]);
      deletedKeys++;
    }

    if (rawManifest !== null && rawManifest !== undefined) {
      deletedKeys++;
    }
    props.deleteProperty(cleanKey);

    return {
      ok: true,
      key: cleanKey,
      deletedKeys: deletedKeys
    };
  }

  /**
   * Creates an execution runtime supervisor that tracks elapsed time and signals
   * when execution must yield before hitting Google's hard 6-minute limit.
   *
   * @param {number} maxRunTimeMs - Execution budget in milliseconds (default: 240,000 ms)
   * @returns {Object} Budget supervisor instance
   */
  function createExecutionBudget(maxRunTimeMs) {
    const budget = typeof maxRunTimeMs === "number" ? maxRunTimeMs : DEFAULT_MAX_RUNTIME_MS;
    const startTime = Date.now();

    return {
      startTime: startTime,
      maxRunTimeMs: budget,

      isTimeExpiring: function() {
        return (Date.now() - startTime) >= budget;
      },

      getElapsedMs: function() {
        return Date.now() - startTime;
      },

      getRemainingMs: function() {
        return Math.max(0, budget - (Date.now() - startTime));
      },

      logProgress: function(stage, processed, total) {
        const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
        const remSec = (Math.max(0, budget - (Date.now() - startTime)) / 1000).toFixed(1);
        const totalStr = typeof total === "number" ? " / " + total : "";
        if (typeof Logger !== "undefined") {
          Logger.log("[" + stage + "] Processed " + processed + totalStr + " (" + elapsedSec + "s elapsed, " + remSec + "s budget remaining)");
        }
      }
    };
  }

  /**
   * Dispatches a structured error report to Logger and optionally to email.
   *
   * @param {string} contextName - Pipeline or function name where error occurred
   * @param {Error|string} error - The error object or message
   * @param {Object} options - Optional configuration { notificationEmail: string, silent: boolean }
   * @returns {string} Formatted error log string
   */
  function dispatchError(contextName, error, options) {
    options = options || {};
    const timestamp = new Date().toISOString();
    const errMsg = error && error.message ? error.message : String(error);
    const errStack = error && error.stack ? error.stack : "No stack trace available";

    const formattedLog = [
      "============================================================",
      "[PIPELINE_ERROR] " + contextName + " (" + timestamp + ")",
      "Message: " + errMsg,
      "Stack:   " + errStack,
      "============================================================"
    ].join("\n");

    if (!options.silent && typeof Logger !== "undefined") {
      Logger.log(formattedLog);
    }

    if (options.notificationEmail) {
      try {
        const subject = "[ALERT] Pipeline Error: " + contextName;
        if (typeof MailApp !== "undefined" && typeof MailApp.sendEmail === "function") {
          MailApp.sendEmail(options.notificationEmail, subject, formattedLog);
        } else if (typeof GmailApp !== "undefined" && typeof GmailApp.sendEmail === "function") {
          GmailApp.sendEmail(options.notificationEmail, subject, formattedLog);
        }
      } catch (mailErr) {
        if (typeof Logger !== "undefined") {
          Logger.log("[WARN] Failed to send error notification email: " + mailErr.toString());
        }
      }
    }

    return formattedLog;
  }

  /**
   * Acquires the Apps Script lock before running `fn`, cleanly skipping and logging
   * on contention without throwing. Always releases the lock in `finally`.
   *
   * @param {Function} fn - Work to execute while holding the script lock
   * @param {Object} [options] - { timeoutMs?: number, contextName?: string, fallbackValue?: *, lock?: Object|null }
   * @returns {*} Return value of `fn`, or `options.fallbackValue` when skipped due to contention
   */
  function withScriptLock(fn, options) {
    options = options || {};
    const timeoutMs = typeof options.timeoutMs === "number" ? options.timeoutMs : DEFAULT_LOCK_TIMEOUT_MS;
    const contextName = options.contextName || "Script";
    // Unlocked execution is intentional when LockService is absent (e.g., GAS test contexts).
    const lock = options.lock !== undefined
      ? options.lock
      : ((typeof LockService !== "undefined" && typeof LockService.getScriptLock === "function")
        ? LockService.getScriptLock()
        : null);

    if (lock && typeof lock.tryLock === "function" && !lock.tryLock(timeoutMs)) {
      if (typeof Logger !== "undefined" && typeof Logger.log === "function") {
        Logger.log("[LOCKED] " + contextName + " is already running; skipping this invocation.");
      }
      return options.fallbackValue;
    }

    try {
      return fn();
    } finally {
      if (lock && typeof lock.releaseLock === "function") {
        lock.releaseLock();
      }
    }
  }

  /**
   * Safely wraps a function execution with the error dispatcher.
   */
  function safeExecute(contextName, fn, fallbackValue, options) {
    try {
      return fn();
    } catch (e) {
      dispatchError(contextName, e, options);
      return fallbackValue;
    }
  }

  /**
   * Removes existing project triggers matching a specific handler name or list of handler names.
   * If handlerNames is omitted or null, deletes all triggers for the project.
   *
   * @param {string|Array<string>} [handlerNames] - Handler function name(s) to remove
   * @returns {number} Number of deleted triggers
   */
  function clearTriggers(handlerNames) {
    if (typeof ScriptApp === "undefined" || typeof ScriptApp.getProjectTriggers !== "function") {
      return 0;
    }
    const names = Array.isArray(handlerNames)
      ? handlerNames
      : (typeof handlerNames === "string" && handlerNames ? [handlerNames] : null);

    const triggers = ScriptApp.getProjectTriggers();
    let deletedCount = 0;

    for (let i = 0; i < triggers.length; i++) {
      const t = triggers[i];
      const fn = typeof t.getHandlerFunction === "function" ? t.getHandlerFunction() : null;
      if (!names || (fn && names.indexOf(fn) !== -1)) {
        if (typeof ScriptApp.deleteTrigger === "function") {
          ScriptApp.deleteTrigger(t);
          deletedCount++;
        }
      }
    }

    return deletedCount;
  }

  /**
   * Installs an idempotent daily recurring trigger at the specified UTC hour and minute.
   * Automatically clears existing triggers for the handler before creating the new one.
   *
   * @param {string} handlerName - Name of the Apps Script entry function
   * @param {number} [hour=8] - Target hour (0-23)
   * @param {number} [minute=0] - Target minute (0-59)
   * @returns {Object|null} Created trigger object
   */
  function installDailyTrigger(handlerName, hour, minute) {
    if (typeof ScriptApp === "undefined" || typeof ScriptApp.newTrigger !== "function") {
      return null;
    }
    clearTriggers(handlerName);
    hour = typeof hour === "number" ? hour : 8;
    minute = typeof minute === "number" ? minute : 0;

    const trigger = ScriptApp.newTrigger(handlerName)
      .timeBased()
      .everyDays(1)
      .atHour(hour)
      .nearMinute(minute)
      .create();

    if (typeof Logger !== "undefined") {
      const minStr = minute < 10 ? "0" + minute : String(minute);
      Logger.log("[SUCCESS] Installed daily trigger for " + handlerName + " at " + hour + ":" + minStr);
    }

    return trigger;
  }

  /**
   * Installs an idempotent minute-interval recurring trigger.
   * Automatically clears existing triggers for the handler before creating the new one.
   *
   * @param {string} handlerName - Name of the Apps Script entry function
   * @param {number} [intervalMinutes=30] - Interval in minutes (1, 5, 10, 15, 30)
   * @returns {Object|null} Created trigger object
   */
  function installIntervalTrigger(handlerName, intervalMinutes) {
    if (typeof ScriptApp === "undefined" || typeof ScriptApp.newTrigger !== "function") {
      return null;
    }
    clearTriggers(handlerName);
    intervalMinutes = typeof intervalMinutes === "number" ? intervalMinutes : 30;

    const trigger = ScriptApp.newTrigger(handlerName)
      .timeBased()
      .everyMinutes(intervalMinutes)
      .create();

    if (typeof Logger !== "undefined") {
      Logger.log("[SUCCESS] Installed " + intervalMinutes + "-minute recurring time trigger for " + handlerName);
    }

    return trigger;
  }

  /**
   * Installs an idempotent weekly recurring trigger on the specified weekday.
   * Automatically clears existing triggers for the handler before creating the new one.
   *
   * @param {string} handlerName - Name of the Apps Script entry function
   * @param {Object} [dayOfWeek] - ScriptApp.WeekDay value (defaults to MONDAY)
   * @param {number} [hour=9] - Target hour (0-23)
   * @returns {Object|null} Created trigger object
   */
  function installWeeklyTrigger(handlerName, dayOfWeek, hour) {
    if (typeof ScriptApp === "undefined" || typeof ScriptApp.newTrigger !== "function") {
      return null;
    }
    clearTriggers(handlerName);
    hour = typeof hour === "number" ? hour : 9;
    const defaultDay = (typeof ScriptApp !== "undefined" && ScriptApp.WeekDay && ScriptApp.WeekDay.MONDAY)
      ? ScriptApp.WeekDay.MONDAY
      : dayOfWeek;
    const day = dayOfWeek || defaultDay;

    const trigger = ScriptApp.newTrigger(handlerName)
      .timeBased()
      .onWeekDay(day)
      .atHour(hour)
      .create();

    if (typeof Logger !== "undefined") {
      Logger.log("[SUCCESS] Installed weekly trigger for " + handlerName + " on " + day + " at " + hour + ":00");
    }

    return trigger;
  }

  /**
   * Dispatches an actionable task alert to Google Tasks, with optional fallback email notification.
   *
   * @param {string} title - Task title
   * @param {string} [notes] - Detailed notes or error body
   * @param {Object} [options] - Configuration options { taskListId, dueDays, dueIsoString, fallbackEmail }
   * @returns {Object|null} Created task resource or null
   */
  function createTaskAlert(title, notes, options) {
    options = options || {};
    const taskListId = options.taskListId || "@default";

    try {
      if (typeof Tasks !== "undefined" && Tasks.newTask && Tasks.Tasks && typeof Tasks.Tasks.insert === "function") {
        const task = Tasks.newTask();
        task.title = title || "System Alert";
        task.notes = notes || "";
        if (options.dueIsoString) {
          task.due = options.dueIsoString;
        } else if (typeof options.dueDays === "number") {
          const d = new Date();
          d.setDate(d.getDate() + options.dueDays);
          task.due = d.toISOString();
        }
        const created = Tasks.Tasks.insert(task, taskListId);
        if (typeof Logger !== "undefined") {
          Logger.log("[SUCCESS] Created Google Task alert: " + title);
        }
        return created;
      }
    } catch (err) {
      if (typeof Logger !== "undefined") {
        Logger.log("[WARN] Google Tasks API alert failed: " + err.toString());
      }
    }

    if (options.fallbackEmail) {
      sendEmailDigest({
        recipient: options.fallbackEmail,
        subject: "[ALERT] " + (title || "System Alert"),
        body: notes || "No additional details provided."
      });
    }

    return null;
  }

  /**
   * Upserts an alert Google Task keyed by provenance marker `[Spark-Alert: <alertKey>]`.
   * If an uncompleted task with the same marker already exists, updates its notes and timestamp
   * in place instead of creating a duplicate task.
   *
   * With options.updateOnly, only an existing open task is updated: when none is found (or the
   * Tasks API is unavailable) nothing is created and no fallback email is sent. Callers use this
   * to keep refreshing an open alert after their own daily alert guard has already fired.
   *
   * @param {string} alertKey - Stable alert identifier (e.g. 'QUOTA_EXHAUSTED')
   * @param {string} title - Task title
   * @param {string} [notes] - Detailed alert notes
   * @param {Object} [options] - { taskListId, dueDays, dueIsoString, fallbackEmail, updateOnly }
   * @returns {Object|null} Created or updated task resource, or null on fallback / no-op
   */
  function upsertAlertTask(alertKey, title, notes, options) {
    options = options || {};
    const taskListId = options.taskListId || "@default";
    const cleanKey = String(alertKey || "GENERAL").trim();
    const marker = "[Spark-Alert: " + cleanKey + "]";
    const timestamp = new Date().toISOString();
    const rawNotes = String(notes || "").trim();
    const baseNotes = rawNotes.indexOf(marker) !== -1
      ? rawNotes
      : (rawNotes ? marker + "\n" + rawNotes : marker);
    const stampedNotes = baseNotes + "\n\nLast updated: " + timestamp;

    try {
      if (typeof Tasks !== "undefined" && Tasks.Tasks && typeof Tasks.Tasks.list === "function") {
        let existing = null;
        let pageToken = null;
        let pageCount = 0;
        const maxPages = 10;

        while (pageCount < maxPages && !existing) {
          const listParams = { showCompleted: false, maxResults: 100 };
          if (pageToken) listParams.pageToken = pageToken;
          const listed = Tasks.Tasks.list(taskListId, listParams);
          const items = (listed && Array.isArray(listed.items)) ? listed.items : [];
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item && item.status !== "completed" && String(item.notes || "").indexOf(marker) !== -1) {
              existing = item;
              break;
            }
          }
          pageCount++;
          pageToken = (listed && listed.nextPageToken) ? listed.nextPageToken : null;
          if (!pageToken) break;
        }

        if (existing && existing.id) {
          const patchPayload = {
            title: title || existing.title || "System Alert",
            notes: stampedNotes
          };
          if (options.dueIsoString) {
            patchPayload.due = options.dueIsoString;
          } else if (typeof options.dueDays === "number") {
            const d = new Date();
            d.setDate(d.getDate() + options.dueDays);
            patchPayload.due = d.toISOString();
          }

          let updated = null;
          if (typeof Tasks.Tasks.patch === "function") {
            updated = Tasks.Tasks.patch(patchPayload, taskListId, existing.id);
          } else if (typeof Tasks.Tasks.update === "function") {
            const merged = Object.assign({}, existing, patchPayload);
            updated = Tasks.Tasks.update(merged, taskListId, existing.id);
          } else {
            existing.title = patchPayload.title;
            existing.notes = patchPayload.notes;
            updated = existing;
          }

          if (typeof Logger !== "undefined") {
            Logger.log("[SUCCESS] Updated existing Google Task alert " + marker + ": " + patchPayload.title);
          }
          return updated || Object.assign({}, existing, patchPayload);
        }
      }
    } catch (err) {
      if (typeof Logger !== "undefined") {
        Logger.log("[WARN] Google Tasks upsert check failed for " + marker + ": " + err.toString());
      }
    }

    if (options.updateOnly) {
      if (typeof Logger !== "undefined") {
        Logger.log("[INFO] No open Google Task alert to update for " + marker + "; updateOnly set, nothing created.");
      }
      return null;
    }

    return createTaskAlert(title, stampedNotes, options);
  }

  /**
   * Sends an email digest via GmailApp or MailApp with robust error handling.
   *
   * @param {Object} options - { recipient, subject, body, htmlBody, cc, bcc, name }
   * @returns {boolean} True if sent successfully, false otherwise
   */
  function sendEmailDigest(options) {
    if (!options || !options.recipient || !options.subject) return false;
    const recipient = options.recipient;
    const subject = options.subject;
    const body = options.body || "";
    const emailOptions = {};
    if (options.htmlBody) emailOptions.htmlBody = options.htmlBody;
    if (options.cc) emailOptions.cc = options.cc;
    if (options.bcc) emailOptions.bcc = options.bcc;
    if (options.name) emailOptions.name = options.name;

    try {
      if (typeof GmailApp !== "undefined" && typeof GmailApp.sendEmail === "function") {
        GmailApp.sendEmail(recipient, subject, body, emailOptions);
        return true;
      } else if (typeof MailApp !== "undefined" && typeof MailApp.sendEmail === "function") {
        MailApp.sendEmail(recipient, subject, body, emailOptions);
        return true;
      }
    } catch (e) {
      if (typeof Logger !== "undefined") {
        Logger.log("[ERROR] sendEmailDigest failed: " + e.toString());
      }
    }
    return false;
  }

  function resolveControlPlaneSpreadsheetId_(options) {
    if (options && typeof options.spreadsheetId === "string") {
      const trimmed = options.spreadsheetId.trim();
      if (trimmed) return trimmed;
    }
    try {
      const props = resolvePropertiesStore_(options);
      if (!props || typeof props.getProperty !== "function") {
        return "";
      }
      const raw = props.getProperty(CONTROL_PLANE_SHEET_ID_KEY);
      return typeof raw === "string" ? raw.trim() : "";
    } catch (err) {
      logWarn_("resolveControlPlaneSpreadsheetId_: PropertiesService read failed: " + String(err && err.message ? err.message : err));
      return "";
    }
  }

  function resolveControlPlaneSpreadsheet_(options, callerName) {
    const spreadsheetId = resolveControlPlaneSpreadsheetId_(options);
    if (!spreadsheetId) {
      logWarn_(callerName + ": " + CONTROL_PLANE_SHEET_ID_KEY + " is unset; skipping Control Plane access.");
      return null;
    }
    if (typeof SpreadsheetApp === "undefined" || typeof SpreadsheetApp.openById !== "function") {
      logWarn_(callerName + ": SpreadsheetApp.openById is unavailable; skipping Control Plane access.");
      return null;
    }
    try {
      const ss = SpreadsheetApp.openById(spreadsheetId);
      if (!ss) {
        logWarn_(callerName + ": Control Plane spreadsheet '" + spreadsheetId + "' returned null.");
        return null;
      }
      return ss;
    } catch (err) {
      logWarn_(callerName + ": failed to open Control Plane spreadsheet '" + spreadsheetId + "': " + String(err && err.message ? err.message : err));
      return null;
    }
  }

  /**
   * Checks Automation_Control_Plane -> System_Config for SYSTEM_STATE_MACHINE.
   * Fails open (returns { paused: false }) if CONTROL_PLANE_SHEET_ID is unset,
   * SpreadsheetApp is unavailable, or the spreadsheet/tab cannot be read.
   *
   * @param {string} [pipelineId] - Optional pipeline identifier for logging context
   * @param {Object} [options] - { spreadsheetId?: string, properties?: Properties, configTab?: string }
   * @returns {{ paused: boolean, reason?: string }}
   */
  function isPipelinePaused(pipelineId, options) {
    options = options || {};
    const label = pipelineId ? ("isPipelinePaused(" + pipelineId + ")") : "isPipelinePaused";
    const ss = resolveControlPlaneSpreadsheet_(options, label);
    if (!ss) {
      return { paused: false };
    }
    try {
      const tabName = options.configTab || CONTROL_PLANE_CONFIG_TAB;
      const sheet = typeof ss.getSheetByName === "function" ? ss.getSheetByName(tabName) : null;
      if (!sheet) {
        logWarn_(label + ": missing tab '" + tabName + "'; failing open.");
        return { paused: false };
      }
      const dataRange = typeof sheet.getDataRange === "function" ? sheet.getDataRange() : null;
      const rows = dataRange && typeof dataRange.getValues === "function" ? dataRange.getValues() : [];
      if (!Array.isArray(rows)) {
        return { paused: false };
      }
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row) || row.length < 2) continue;
        const key = String(row[0] || "").trim().toUpperCase();
        if (key === CONTROL_PLANE_STATE_KEY) {
          const state = String(row[1] || "").trim().toUpperCase();
          if (state === "PAUSED") {
            const reason = row.length >= 3 && row[2] !== null && row[2] !== undefined
              ? String(row[2]).trim()
              : "";
            return reason ? { paused: true, reason: reason } : { paused: true };
          }
          return { paused: false };
        }
      }
      return { paused: false };
    } catch (err) {
      logWarn_(label + ": failed reading " + CONTROL_PLANE_STATE_KEY + "; failing open: " + String(err && err.message ? err.message : err));
      return { paused: false };
    }
  }

  function detectTelemetryHeaderOffset_(sheet) {
    try {
      if (!sheet || typeof sheet.getRange !== "function") return 0;
      const lastCol = typeof sheet.getLastColumn === "function" ? sheet.getLastColumn() : 0;
      const numCols = lastCol > 0 ? Math.min(lastCol, 20) : 12;
      const headerRange = sheet.getRange(1, 1, 1, numCols);
      if (!headerRange || typeof headerRange.getValues !== "function") return 0;
      const values = headerRange.getValues();
      const headerRow = Array.isArray(values) && Array.isArray(values[0]) ? values[0] : [];
      for (let i = 0; i < headerRow.length; i++) {
        if (String(headerRow[i] || "").trim().toLowerCase() === "run timestamp") {
          return i;
        }
      }
      return 0;
    } catch (err) {
      logWarn_("detectTelemetryHeaderOffset_: failed reading header row; defaulting to offset 0: " + String(err && err.message ? err.message : err));
      return 0;
    }
  }

  /**
   * Appends a structured run log row to Automation_Control_Plane -> Run_Telemetry.
   * Dynamically inspects the header row for "Run Timestamp" to align leading spacer
   * columns (defaulting to column 1 / offset 0 if absent).
   * Uses options.sheetKit.batchAppendRows when supplied, falling back to sheet.appendRow.
   * Never throws: gracefully no-ops and returns false if Control Plane is unset or unreachable.
   *
   * @param {Object} entry - Telemetry fields { runTimestamp, pipelineName, pipelineId, executionEngine, status, itemsProcessed, itemsQueued, tokensModel, errors, outputLink, summary }
   * @param {Object} [options] - { spreadsheetId?: string, properties?: Properties, telemetryTab?: string, sheetKit?: Object }
   * @returns {boolean} True if row was appended, false otherwise
   */
  function logRunTelemetry(entry, options) {
    options = options || {};
    entry = entry || {};
    const ss = resolveControlPlaneSpreadsheet_(options, "logRunTelemetry");
    if (!ss) {
      return false;
    }
    try {
      const tabName = options.telemetryTab || CONTROL_PLANE_TELEMETRY_TAB;
      const sheet = typeof ss.getSheetByName === "function" ? ss.getSheetByName(tabName) : null;
      if (!sheet) {
        logWarn_("logRunTelemetry: missing tab '" + tabName + "'; skipping write.");
        return false;
      }
      const headerOffset = detectTelemetryHeaderOffset_(sheet);
      const leadingPadding = headerOffset > 0 ? new Array(headerOffset).fill("") : [];
      const row = leadingPadding.concat([
        entry.runTimestamp || new Date().toISOString(),
        entry.pipelineName || entry.pipelineId || "",
        entry.executionEngine || "Apps Script",
        entry.status || "",
        entry.itemsProcessed || 0,
        entry.itemsQueued || 0,
        entry.tokensModel || "0 / N/A",
        entry.errors || "",
        entry.outputLink || "",
        entry.summary || ""
      ]);
      const sk = options.sheetKit || null;
      if (sk && typeof sk.batchAppendRows === "function") {
        sk.batchAppendRows(sheet, [row]);
        return true;
      }
      if (typeof sheet.appendRow === "function") {
        const sanitizedRow = row.map(function (cell) {
          if (typeof cell === "string" && /^[=+\-@\t\r]/.test(cell)) {
            return "'" + cell;
          }
          return cell;
        });
        sheet.appendRow(sanitizedRow);
        return true;
      }
      logWarn_("logRunTelemetry: neither options.sheetKit.batchAppendRows nor sheet.appendRow is available; skipping write.");
      return false;
    } catch (err) {
      logWarn_("logRunTelemetry: write skipped (" + entry.status + "): " + String(err && err.message ? err.message : err));
      return false;
    }
  }

  return {
    DEFAULT_MAX_RUNTIME_MS: DEFAULT_MAX_RUNTIME_MS,
    DEFAULT_LOCK_TIMEOUT_MS: DEFAULT_LOCK_TIMEOUT_MS,
    DEFAULT_STATE_CHUNK_BYTES: DEFAULT_STATE_CHUNK_BYTES,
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
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = Harness;
}
