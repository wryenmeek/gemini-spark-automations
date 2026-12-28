/**
 * GeminiFleet.js — Full-fleet Dynamic Model Discovery, Tiered Failover & Daily Quota State Tracking
 * Part of SparkCore (Google Apps Script Shared Library)
 */

var GeminiFleet = (function() {
  const DEFAULT_MODEL_LADDER = [
    "gemini-3.8-flash",              // Tier 1: Primary 3.x workhorse (optimal extraction & reasoning)
    "gemini-3.5-flash-lite",         // Tier 2: Separate high-speed 3.x lite quota bucket
    "gemini-3.1-flash-lite",         // Tier 3: Secondary 3.x lite quota bucket
    "gemini-3.1-pro-preview",        // Tier 4: Deep reasoning 3.x pro cluster
    "gemini-2.5-flash",              // Tier 5: Stable 2.5 flash fallback
    "gemini-2.5-flash-lite",         // Tier 6: Stable 2.5 flash-lite fallback
    "gemini-flash-latest",           // Tier 7: Rolling latest production flash release
    "gemini-flash-lite-latest",      // Tier 8: Rolling latest lite flash release
    "gemini-2.5-pro",                // Tier 9: Deep reasoning 2.5 pro cluster
    "gemini-pro-latest"              // Tier 10: Rolling latest production pro release
  ];

  function getModelPriority(modelName) {
    const clean = String(modelName || "").replace(/^models\//, "");
    const idx = DEFAULT_MODEL_LADDER.indexOf(clean);
    if (idx !== -1) return (idx + 1) * 10;
    // Dynamically discovered Flash models not hardcoded in the ladder still rank ahead of Pro fallbacks
    if (clean.toLowerCase().indexOf("flash") !== -1) return 85;
    return 999;
  }

  const PRIORITY_MAP = {};
  DEFAULT_MODEL_LADDER.forEach(function(m, i) {
    PRIORITY_MAP[m] = (i + 1) * 10;
  });

  // Discovery keeps only general-purpose chat/text models: names must start with
  // DISCOVERABLE_MODEL_PREFIX and contain none of these single-modality, agentic,
  // or non-generative markers (TTS, image/Imagen, Lyria music, robotics, embeddings,
  // native-audio/Live API, Veo video, Decisions classifiers, Gemma open weights).
  const DISCOVERABLE_MODEL_PREFIX = "gemini-";
  const EXCLUDED_KEYWORDS = [
    "tts", "image", "lyria", "transcribe", "robotics",
    "computer-use", "deep-research", "banana", "embed", "embedding", "aqa", "gemma",
    "audio", "live", "veo", "decision"
  ];

  /**
   * True when a model name (with or without "models/") is a general-purpose generative
   * chat model eligible for the dynamic ladder.
   */
  function isDiscoverableModelName(modelName) {
    const lower = String(modelName || "").trim().replace(/^models\//, "").toLowerCase();
    if (lower.indexOf(DISCOVERABLE_MODEL_PREFIX) !== 0) return false;
    return !EXCLUDED_KEYWORDS.some(function(keyword) { return lower.includes(keyword); });
  }

  // Gemini Decisions API (`/v1beta/decisions`) models: classification answers with 0 output tokens.
  const DECISIONS_MODEL = "gemini-decision-1";
  const DECISIONS_MODEL_V2 = "gemini-decision-2";

  function _normalizeModelName(name) {
    return String(name || "").trim().replace(/^models\//, "");
  }

  function _normalizeTokenCount(val) {
    if (typeof val !== "number" || !isFinite(val) || val < 0) return 0;
    return Math.floor(val);
  }

  function _normalizeTokenLimit(maxTokens) {
    let raw = maxTokens;
    if (raw && typeof raw === "object") {
      raw = raw.maxTokens !== undefined ? raw.maxTokens : raw.maxTokensPerSession;
    }
    if (raw === undefined || raw === null || raw === Infinity) return null;
    if (typeof raw === "string") {
      if (raw.trim() === "") return null;
      raw = Number(raw);
    }
    if (typeof raw !== "number" || isNaN(raw) || raw === Infinity) return null;
    if (raw < 0) return 0;
    return Math.floor(raw);
  }

  function _extractUsageCounts(usageMetadata) {
    if (!usageMetadata || typeof usageMetadata !== "object") {
      return { promptTokens: 0, outputTokens: 0, totalTokens: 0 };
    }
    const promptTokens = _normalizeTokenCount(
      usageMetadata.promptTokenCount !== undefined
        ? usageMetadata.promptTokenCount
        : (usageMetadata.promptTokens !== undefined ? usageMetadata.promptTokens : usageMetadata.inputTokens)
    );
    const candidateTokens = _normalizeTokenCount(
      usageMetadata.candidatesTokenCount !== undefined
        ? usageMetadata.candidatesTokenCount
        : (usageMetadata.outputTokenCount !== undefined ? usageMetadata.outputTokenCount : usageMetadata.outputTokens)
    );
    const thoughtsTokens = _normalizeTokenCount(usageMetadata.thoughtsTokenCount);
    const outputTokens = candidateTokens + thoughtsTokens;
    const rawTotal = usageMetadata.totalTokenCount !== undefined
      ? usageMetadata.totalTokenCount
      : usageMetadata.totalTokens;
    const totalTokens = Math.max(_normalizeTokenCount(rawTotal), promptTokens + outputTokens);

    return {
      promptTokens: promptTokens,
      outputTokens: outputTokens,
      totalTokens: totalTokens
    };
  }

  /**
   * Creates an isolated token budget tracker for a batch run or agent session.
   * Mirrors Harness.createExecutionBudget: pass null/undefined for unbounded tracking,
   * or a non-negative token limit (number, numeric string, or { maxTokens / maxTokensPerSession }).
   */
  function createTokenBudget(maxTokens) {
    let limit = _normalizeTokenLimit(maxTokens);
    let promptTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let callCount = 0;

    function resolveEffectiveLimit(overrideLimit) {
      if (overrideLimit === undefined) return limit;
      const normalized = _normalizeTokenLimit(overrideLimit);
      if (normalized === null) return limit;
      if (limit === null) return normalized;
      return Math.min(limit, normalized);
    }

    function getUsage(overrideLimit) {
      const effectiveLimit = resolveEffectiveLimit(overrideLimit);
      const exceeded = effectiveLimit !== null && totalTokens >= effectiveLimit;
      return {
        promptTokens: promptTokens,
        outputTokens: outputTokens,
        totalTokens: totalTokens,
        callCount: callCount,
        maxTokens: effectiveLimit,
        remainingTokens: effectiveLimit === null ? null : Math.max(0, effectiveLimit - totalTokens),
        exceeded: exceeded
      };
    }

    return {
      record: function(usageMetadata) {
        const counts = _extractUsageCounts(usageMetadata);
        promptTokens += counts.promptTokens;
        outputTokens += counts.outputTokens;
        totalTokens += counts.totalTokens;
        callCount += 1;
        return getUsage();
      },
      isExceeded: function(overrideLimit) {
        const effectiveLimit = resolveEffectiveLimit(overrideLimit);
        return effectiveLimit !== null && totalTokens >= effectiveLimit;
      },
      getUsage: getUsage,
      setLimit: function(nextMaxTokens) {
        limit = _normalizeTokenLimit(nextMaxTokens);
        return getUsage();
      },
      reset: function(nextMaxTokens) {
        promptTokens = 0;
        outputTokens = 0;
        totalTokens = 0;
        callCount = 0;
        if (arguments.length > 0) {
          limit = _normalizeTokenLimit(nextMaxTokens);
        }
        return getUsage();
      }
    };
  }

  const sessionTokenBudget = createTokenBudget(null);

  /**
   * Returns a snapshot of cumulative token usage for the current GeminiFleet run.
   */
  function getSessionTokenUsage() {
    return sessionTokenBudget.getUsage();
  }

  /**
   * Resets cumulative session token counters to zero and sets an optional budget cap.
   * Omit maxTokens (or pass null) to keep unbounded default behavior.
   */
  function resetSessionTokenBudget(maxTokens) {
    return sessionTokenBudget.reset(arguments.length > 0 ? maxTokens : null);
  }

  function _resolveTokenBudget(options) {
    if (
      options &&
      options.tokenBudget &&
      typeof options.tokenBudget.isExceeded === "function" &&
      typeof options.tokenBudget.record === "function" &&
      typeof options.tokenBudget.getUsage === "function"
    ) {
      return options.tokenBudget;
    }
    return sessionTokenBudget;
  }

  function _getOverrideTokenLimit(options) {
    if (!options) return undefined;
    if (options.maxTokensPerSession !== undefined) return options.maxTokensPerSession;
    if (options.maxTokens !== undefined) return options.maxTokens;
    return undefined;
  }

  function _checkTokenBudgetExceeded(activeBudget, options) {
    const overrideLimit = _getOverrideTokenLimit(options);
    if (!activeBudget.isExceeded(overrideLimit)) return false;
    const usage = activeBudget.getUsage(overrideLimit);
    const reason = "Session token budget exceeded (" + usage.totalTokens + " / " + usage.maxTokens + " tokens used).";
    if (typeof Logger !== "undefined") {
      Logger.log("[TOKEN_BUDGET_EXCEEDED] " + reason + " Stopping further model calls.");
    }
    if (options && options.throwOnFailure) {
      const err = new Error(reason);
      err.code = "TOKEN_BUDGET_EXCEEDED";
      err.usage = usage;
      throw err;
    }
    if (options && typeof options.onBudgetExceeded === "function") {
      options.onBudgetExceeded({ error: "TOKEN_BUDGET_EXCEEDED", reason: reason, usage: usage });
    }
    return true;
  }

  /**
   * Distinguishes daily quota exhaustion (RPD) from per-minute transient limits (RPM).
   */
  function isDailyQuotaError(statusCode, responseText) {
    if (statusCode !== 429) return false;
    if (!responseText) return false;
    const text = String(responseText).toLowerCase();
    return (
      text.includes("per day") ||
      text.includes("perday") ||
      text.includes("requests per day") ||
      text.includes("daily") ||
      text.includes("free tier per day") ||
      text.includes("limit: 0") ||
      text.includes("quota exceeded for quota metric 'generatecontent requests' and limit 'generatecontent requests per day")
    );
  }

  /**
   * Calculates remaining seconds until the next Pacific midnight (America/Los_Angeles),
   * when Google AI Studio daily RPD quotas reset.
   */
  function getSecondsUntilPacificMidnight() {
    try {
      const now = new Date();
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      }).formatToParts(now);
      const map = {};
      parts.forEach(function(p) { map[p.type] = parseInt(p.value, 10); });
      const hour = (map.hour === 24 ? 0 : map.hour) || 0;
      const minute = map.minute || 0;
      const second = map.second || 0;
      const elapsedToday = hour * 3600 + minute * 60 + second;
      return Math.max(60, 86400 - elapsedToday);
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
   * Marks a model as daily-exhausted across CacheService (memory) and ScriptProperties (durable).
   */
  function markModelDailyExhausted(model) {
    const secondsLeft = getSecondsUntilPacificMidnight();
    const resetTimestamp = Date.now() + secondsLeft * 1000;

    try {
      if (typeof CacheService !== "undefined" && CacheService.getScriptCache) {
        const cache = CacheService.getScriptCache();
        if (cache) {
          cache.put("DAILY_EXHAUSTED_" + model, "true", Math.min(21600, secondsLeft));
        }
      }
    } catch (e) {
      if (typeof Logger !== "undefined") Logger.log("[WARN] CacheService update failed: " + e.toString());
    }

    try {
      if (typeof PropertiesService !== "undefined" && PropertiesService.getScriptProperties) {
        const props = PropertiesService.getScriptProperties();
        if (props) {
          props.setProperty("DAILY_EXHAUSTED_" + model, String(resetTimestamp));
        }
      }
    } catch (e) {
      if (typeof Logger !== "undefined") Logger.log("[WARN] ScriptProperties update failed: " + e.toString());
    }

    const hoursLeft = (secondsLeft / 3600).toFixed(1);
    if (typeof Logger !== "undefined") {
      Logger.log('[DAILY_LIMIT_EXCEEDED] Model "' + model + '" hit daily quota limit. Banned until Pacific midnight (~' + hoursLeft + 'h remaining).');
    }
  }

  /**
   * Checks if a model is currently banned due to daily quota exhaustion.
   */
  function isModelDailyExhausted(model) {
    try {
      if (typeof CacheService !== "undefined" && CacheService.getScriptCache) {
        const cache = CacheService.getScriptCache();
        if (cache && cache.get("DAILY_EXHAUSTED_" + model) === "true") {
          return true;
        }
      }

      if (typeof PropertiesService !== "undefined" && PropertiesService.getScriptProperties) {
        const props = PropertiesService.getScriptProperties();
        if (props) {
          const resetTimeStr = props.getProperty("DAILY_EXHAUSTED_" + model);
          if (resetTimeStr) {
            const resetTime = parseInt(resetTimeStr, 10);
            if (Date.now() < resetTime) {
              return true;
            } else {
              props.deleteProperty("DAILY_EXHAUSTED_" + model);
              return false;
            }
          }
        }
      }
    } catch (e) {
      if (typeof Logger !== "undefined") Logger.log('[WARN] Error checking model exhaustion status for "' + model + '": ' + e.toString());
    }
    return false;
  }

  /**
   * Clears all model bans from CacheService and ScriptProperties.
   */
  function clearModelBans() {
    try {
      let cache = null;
      if (typeof CacheService !== "undefined" && CacheService.getScriptCache) {
        cache = CacheService.getScriptCache();
      }

      DEFAULT_MODEL_LADDER.forEach(function(m) {
        if (cache) {
          try {
            cache.remove("DAILY_EXHAUSTED_" + m);
          } catch (e) {
            if (typeof Logger !== "undefined") Logger.log('[WARN] Failed to remove cache entry for "' + m + '": ' + e.toString());
          }
        }
      });

      if (typeof PropertiesService !== "undefined" && PropertiesService.getScriptProperties) {
        const props = PropertiesService.getScriptProperties();
        if (props) {
          const allProps = props.getProperties();
          Object.keys(allProps).forEach(function(k) {
            if (k.indexOf("DAILY_EXHAUSTED_") === 0) {
              if (cache) {
                try {
                  cache.remove(k);
                } catch (e) {
                  if (typeof Logger !== "undefined") Logger.log('[WARN] Failed to remove cache entry "' + k + '": ' + e.toString());
                }
              }
              try {
                props.deleteProperty(k);
              } catch (e) {
                if (typeof Logger !== "undefined") Logger.log('[WARN] Failed to delete script property "' + k + '": ' + e.toString());
              }
            }
          });
        }
      }
    } catch (e) {
      if (typeof Logger !== "undefined") Logger.log("[WARN] Error clearing model bans: " + e.toString());
    }
  }

  /**
   * Dynamically queries the Gemini API to discover all available models supporting generateContent,
   * paginating across all pages, filtering out specialized/image/gemma endpoints, and prioritizing Flash tiers.
   */
  function discoverAvailableModels(apiKey, options) {
    options = options || {};
    const cacheKey = "DISCOVERED_GEMINI_MODELS";

    if (!options.bypassCache) {
      try {
        if (typeof CacheService !== "undefined" && CacheService.getScriptCache) {
          const cache = CacheService.getScriptCache();
          if (cache) {
            const cached = cache.get(cacheKey);
            if (cached) {
              // Re-filter so lists cached before a filter change never resurface excluded models
              const cachedModels = JSON.parse(cached);
              if (Array.isArray(cachedModels)) {
                const filteredCached = cachedModels.filter(isDiscoverableModelName);
                if (filteredCached.length > 0) return filteredCached;
              }
            }
          }
        }
      } catch (e) {
        if (typeof Logger !== "undefined") Logger.log("[WARN] CacheService lookup failed: " + e.toString());
      }
    }

    if (!apiKey) {
      return DEFAULT_MODEL_LADDER;
    }

    const baseUrl = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100";
    try {
      if (typeof UrlFetchApp !== "undefined") {
        const rawModels = [];
        let pageToken = null;
        let pageCount = 0;

        do {
          const url = pageToken ? (baseUrl + "&pageToken=" + encodeURIComponent(pageToken)) : baseUrl;
          const response = UrlFetchApp.fetch(url, {
            method: "get",
            headers: {
              "x-goog-api-key": apiKey
            },
            muteHttpExceptions: true
          });
          if (response.getResponseCode() !== 200) break;
          const json = JSON.parse(response.getContentText());
          if (Array.isArray(json.models)) { rawModels.push.apply(rawModels, json.models); }
          pageToken = json.nextPageToken || null;
          pageCount++;
        } while (pageToken && pageCount < 10);

        if (rawModels.length > 0) {
          const discovered = rawModels
            .filter(function(m) {
              return Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent");
            })
            .map(function(m) {
              return m.name.replace(/^models\//, "");
            })
            .filter(isDiscoverableModelName)
            .sort(function(a, b) {
              return getModelPriority(a) - getModelPriority(b);
            });

          if (discovered.length > 0) {
            try {
              if (typeof CacheService !== "undefined" && CacheService.getScriptCache) {
                const cache = CacheService.getScriptCache();
                if (cache) {
                  cache.put(cacheKey, JSON.stringify(discovered), 21600); // 6 hours
                }
              }
            } catch (e) {
              if (typeof Logger !== "undefined") {
                Logger.log("[WARN] CacheService put failed for discovered models: " + e.toString());
              }
            }
            if (typeof Logger !== "undefined") {
              Logger.log("[MODEL_DISCOVERY] Discovered " + discovered.length + " Gemini models: [" + discovered.join(", ") + "]");
            }
            return discovered;
          }
        }
      }
    } catch (e) {
      if (typeof Logger !== "undefined") {
        Logger.log("[WARN] Dynamic model discovery failed (" + e.toString() + "). Falling back to default ladder.");
      }
    }

    return DEFAULT_MODEL_LADDER;
  }

  /**
   * Returns true if a provided array matches DEFAULT_MODEL_LADDER by value
   * (so callers passing SparkCore.DEFAULT_MODEL_LADDER, which returns a .slice() copy,
   * still get live model discovery rather than silently bypassing it).
   */
  function _isDefaultLadder(arr) {
    if (!Array.isArray(arr) || arr.length !== DEFAULT_MODEL_LADDER.length) return false;
    for (let i = 0; i < arr.length; i++) {
      if (String(arr[i] || "").trim().replace(/^models\//, "") !== DEFAULT_MODEL_LADDER[i]) {
        return false;
      }
    }
    return true;
  }

  /**
   * Assembles the active dynamic model ladder filtering out daily-banned models.
   */
  function getDynamicModelLadder(apiKey, configLadder) {
    let candidates = [];
    if (typeof configLadder === "string" && configLadder.trim()) {
      candidates = [configLadder.trim().replace(/^models\//, "")];
    } else if (Array.isArray(configLadder) && configLadder.length > 0 && !_isDefaultLadder(configLadder)) {
      candidates = configLadder.map(function(m) {
        return String(m || "").trim().replace(/^models\//, "");
      }).filter(Boolean);
    } else {
      candidates = discoverAvailableModels(apiKey);
    }

    const activeLadder = candidates.filter(function(m) {
      return !isModelDailyExhausted(m);
    });

    if (activeLadder.length > 0) {
      return activeLadder;
    }

    if (typeof Logger !== "undefined") {
      Logger.log("[WARN] All models in candidate list have hit daily quota limits! Attempting primary model as last resort.");
    }
    return candidates.slice(0, 1);
  }

  /**
   * Calls the Gemini API with dynamic model ladder rotation, exponential backoff, daily limit tracking,
   * and optional session-level token budget enforcement.
   */
  function callGeminiAPI(payload, apiKey, modelOrLadder, options) {
    options = options || {};
    const activeBudget = _resolveTokenBudget(options);
    const preflightStop = _checkTokenBudgetExceeded(activeBudget, options);
    if (preflightStop) return null;

    const ladder = getDynamicModelLadder(apiKey, modelOrLadder);
    if (typeof Logger !== "undefined") {
      Logger.log("[MODEL_LADDER_ACTIVE] Running with active ladder (" + ladder.length + " models): [" + ladder.join(" -> ") + "]");
    }

    let lastErrorDetail = "All models in ladder failed without returning a valid response.";

    for (let i = 0; i < ladder.length; i++) {
      if (typeof options.isTimeExpiring === "function" && options.isTimeExpiring()) {
        if (typeof Logger !== "undefined") {
          Logger.log("[HALT] Execution time budget expiring. Aborting model ladder iteration.");
        }
        return null;
      }

      const iterationStop = _checkTokenBudgetExceeded(activeBudget, options);
      if (iterationStop) return null;

      const rawModel = ladder[i];
      const model = String(rawModel || "").replace(/^models\//, "");
      const url = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent";
      const fetchOptions = {
        method: "post",
        contentType: "application/json",
        headers: {
          "x-goog-api-key": apiKey
        },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      };

      try {
        let response = UrlFetchApp.fetch(url, fetchOptions);
        let code = response.getResponseCode();
        let responseText = response.getContentText();

        // 1. Check for Daily Limit Quota Exhaustion (RPD)
        if (isDailyQuotaError(code, responseText)) {
          lastErrorDetail = 'Model "' + model + '" hit daily quota limit (HTTP 429): ' + responseText.substring(0, 300);
          markModelDailyExhausted(model);
          const nextModel = ladder[i + 1];
          if (nextModel) {
            if (typeof Logger !== "undefined") {
              Logger.log('[MODEL_LADDER_ROTATE] Daily quota exceeded for "' + model + '". Falling back to "' + nextModel + '"...');
            }
            continue;
          } else {
            if (typeof Logger !== "undefined") {
              Logger.log("[MODEL_LADDER_EXHAUSTED] All models in dynamic ladder have exhausted their daily quotas.");
            }
            if (options.throwOnFailure) throw new Error(lastErrorDetail);
            return null;
          }
        }

        // 2. Check for Transient Rate Limits (RPM / 503)
        if (code === 429 || code === 503) {
          const delay = options.retryDelayMs || 1500;
          if (typeof Logger !== "undefined") {
            Logger.log('[QUOTA_TRANSIENT] Model "' + model + '" throttled (HTTP ' + code + '). Pausing ' + delay + 'ms...');
          }
          if (typeof Utilities !== "undefined" && Utilities.sleep && !(typeof options.isTimeExpiring === "function" && options.isTimeExpiring())) {
            Utilities.sleep(delay);
          }
          response = UrlFetchApp.fetch(url, fetchOptions);
          code = response.getResponseCode();
          responseText = response.getContentText();

          if (isDailyQuotaError(code, responseText)) {
            markModelDailyExhausted(model);
          }
        }

        // 3. Fast-exit on deterministic client errors (bad request, invalid API key, permission denied)
        if (code === 400 || code === 401 || code === 403) {
          lastErrorDetail = 'Gemini API client error on "' + model + '" (HTTP ' + code + '): ' + responseText.substring(0, 400);
          if (typeof Logger !== "undefined") {
            Logger.log('[FATAL] ' + lastErrorDetail);
          }
          if (options.throwOnFailure) throw new Error(lastErrorDetail);
          return null;
        }

        // 4. Persistent error on current model: Rotate
        if (code === 429 || code === 503) {
          lastErrorDetail = 'Model "' + model + '" quota/throttle exhausted (HTTP ' + code + '): ' + responseText.substring(0, 300);
          const nextModel = ladder[i + 1];
          if (nextModel) {
            if (typeof Logger !== "undefined") {
              Logger.log('[MODEL_LADDER_ROTATE] Model "' + model + '" quota exhausted (HTTP ' + code + '). Rotating down to "' + nextModel + '"...');
            }
            continue;
          } else {
            if (typeof Logger !== "undefined") {
              Logger.log("[MODEL_LADDER_EXHAUSTED] All models in ladder exhausted.");
            }
            if (options.throwOnFailure) throw new Error(lastErrorDetail);
            return null;
          }
        }

        if (code !== 200) {
          lastErrorDetail = 'Model "' + model + '" returned HTTP ' + code + ': ' + responseText.substring(0, 300);
          if (typeof Logger !== "undefined") {
            Logger.log('[ERROR] ' + lastErrorDetail);
          }
          continue;
        }

        const json = JSON.parse(responseText);
        activeBudget.record(json && json.usageMetadata);

        // Fast-exit on safety, recitation, or blocklist blocks
        const candidate = json.candidates && json.candidates[0];
        const finishReason = candidate && candidate.finishReason;
        const promptFeedback = json.promptFeedback;
        const blockReason = (promptFeedback && promptFeedback.blockReason) ||
          (finishReason === "SAFETY" || finishReason === "RECITATION" || finishReason === "BLOCKLIST" ? finishReason : null);

        if (blockReason) {
          if (typeof Logger !== "undefined") {
            Logger.log('[BLOCKED] Content generation blocked by safety policy (' + blockReason + '). Aborting rotation.');
          }
          return { error: "BLOCKED_BY_SAFETY", reason: blockReason, _modelUsed: model };
        }

        const candidateText = candidate && candidate.content && candidate.content.parts && candidate.content.parts[0] ? candidate.content.parts[0].text : null;
        if (!candidateText) {
          lastErrorDetail = 'Model "' + model + '" returned no candidate text.';
          if (typeof Logger !== "undefined") {
            Logger.log('[WARN] ' + lastErrorDetail);
          }
          continue;
        }

        let parsedData = null;
        try {
          // If candidateText contains markdown code blocks, strip them (even with conversational prelude/coda)
          let cleanJsonText = candidateText.trim();
          const codeBlockMatch = cleanJsonText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
          if (codeBlockMatch) {
            cleanJsonText = codeBlockMatch[1].trim();
          }
          parsedData = JSON.parse(cleanJsonText);
        } catch (_) {
          // Candidate text is unstructured plain text
          parsedData = { text: candidateText };
        }

        if (typeof parsedData === "object" && parsedData !== null) {
          parsedData._modelUsed = model;
        }

        return parsedData;
      } catch (e) {
        if (options.throwOnFailure && e && e.message && e.message.indexOf("HTTP ") !== -1) {
          throw e;
        }
        lastErrorDetail = 'Exception calling model "' + model + '": ' + e.toString();
        if (typeof Logger !== "undefined") {
          Logger.log('[ERROR] ' + lastErrorDetail);
        }
      }
    }

    if (options.throwOnFailure) throw new Error(lastErrorDetail);
    return null;
  }

  /**
   * Calls the Gemini Decisions API (`/v1beta/decisions`), which answers classification
   * questions with 0 output tokens. Request and response follow the `/v1beta/decisions`
   * schema (`{ model, input, questions }` in, `{ answers, usage }` out).
   *
   * Never throws: returns { ok: true, model, latencyMs, results, usage? } on HTTP 200 with an
   * `answers` object, otherwise { ok: false, reason, status? } so callers can fall
   * back to their generative path. A daily-quota 429 bans the model until Pacific midnight
   * (shared with callGeminiAPI), and banned models are skipped without a network call.
   *
   * Optional `options.model` selects the primary Decisions model (defaults to `DECISIONS_MODEL`).
   * Optional `options.fallbackModel` specifies a secondary model to try when the primary fails
   * with a daily quota ban, daily quota error, HTTP 404, or HTTP 429; if omitted, requests
   * targeting `"gemini-decision-2"` implicitly fall back to `DECISIONS_MODEL`.
   */
  function callDecisionsAPI(input, questions, apiKey, options) {
    options = options || {};
    if (!apiKey) return { ok: false, reason: "NO_API_KEY" };
    if (!questions || typeof questions !== "object") return { ok: false, reason: "NO_QUESTIONS" };
    const activeBudget = _resolveTokenBudget(options);
    if (_checkTokenBudgetExceeded(activeBudget, Object.assign({}, options, { throwOnFailure: false }))) {
      return { ok: false, reason: "TOKEN_BUDGET_EXCEEDED", usage: activeBudget.getUsage(_getOverrideTokenLimit(options)) };
    }
    if (typeof UrlFetchApp === "undefined") return { ok: false, reason: "NO_URLFETCH" };

    const primaryModel = _normalizeModelName(options.model || DECISIONS_MODEL);
    const rawFallback = options.fallbackModel !== undefined
      ? options.fallbackModel
      : (primaryModel === DECISIONS_MODEL_V2 ? DECISIONS_MODEL : null);
    const fallbackModel = rawFallback ? _normalizeModelName(rawFallback) : null;
    const candidates = fallbackModel && fallbackModel !== primaryModel
      ? [primaryModel, fallbackModel]
      : [primaryModel];

    const url = "https://generativelanguage.googleapis.com/v1beta/decisions";
    const start = Date.now();
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const hasFallback = i < candidates.length - 1;
      if (isModelDailyExhausted(model)) {
        if (hasFallback) continue;
        return { ok: false, reason: "DAILY_QUOTA_BANNED" };
      }
      try {
        const payload = JSON.stringify({ model: model, input: input, questions: questions });
        const response = UrlFetchApp.fetch(url, {
          method: "post",
          contentType: "application/json",
          headers: {
            "x-goog-api-key": apiKey
          },
          payload: payload,
          muteHttpExceptions: true
        });
        const code = response.getResponseCode();
        const text = response.getContentText();
        if (isDailyQuotaError(code, text)) {
          markModelDailyExhausted(model);
          if (hasFallback) continue;
          return { ok: false, reason: "DAILY_QUOTA", status: code };
        }
        if (code !== 200) {
          if (typeof Logger !== "undefined") {
            Logger.log('[DECISIONS] "' + model + '" returned HTTP ' + code + ": " + String(text || "").substring(0, 300));
          }
          if ((code === 404 || code === 429) && hasFallback) continue;
          return { ok: false, reason: "HTTP_" + code, status: code };
        }
        const json = JSON.parse(text);
        const results = json && json.answers;
        if (!results || typeof results !== "object") {
          return { ok: false, reason: "MALFORMED_RESPONSE", status: code };
        }
        const usageObj = json && json.usage && typeof json.usage === "object" ? json.usage : {};
        activeBudget.record(usageObj);
        return {
          ok: true,
          model: model,
          latencyMs: Date.now() - start,
          results: results,
          usage: usageObj
        };
      } catch (e) {
        if (typeof Logger !== "undefined") {
          Logger.log('[DECISIONS] Exception calling "' + model + '": ' + e.toString());
        }
        return { ok: false, reason: "EXCEPTION" };
      }
    }
  }

  /**
   * Reads one choice answer from a Decisions API `/v1beta/decisions` `answers` map.
   * Returns { selectedOptionId, confidence, probabilities } or null when the answer is
   * missing or malformed, so callers never mistake a parse gap for a real answer.
   * A confidence that is missing or outside 0.0 - 1.0 also returns null: the live scale is not
   * verified, and a 0 - 100 value read as 0 - 1 would pass every threshold.
   */
  function getChoiceDecision(results, questionId) {
    const answer = results && results[questionId];
    if (!answer || typeof answer.choice !== "string" || !answer.choice) return null;
    if (answer.confidence === undefined || answer.confidence === null || answer.confidence === "") return null;
    const confidence = Number(answer.confidence);
    if (!isFinite(confidence) || confidence < 0 || confidence > 1) return null;
    return {
      selectedOptionId: answer.choice,
      confidence: confidence,
      probabilities: answer.probabilities && typeof answer.probabilities === "object" ? answer.probabilities : {}
    };
  }

  return {
    DEFAULT_MODEL_LADDER: DEFAULT_MODEL_LADDER,
    PRIORITY_MAP: PRIORITY_MAP,
    EXCLUDED_KEYWORDS: EXCLUDED_KEYWORDS,
    DISCOVERABLE_MODEL_PREFIX: DISCOVERABLE_MODEL_PREFIX,
    DECISIONS_MODEL: DECISIONS_MODEL,
    isDiscoverableModelName: isDiscoverableModelName,
    callDecisionsAPI: callDecisionsAPI,
    getChoiceDecision: getChoiceDecision,
    isDailyQuotaError: isDailyQuotaError,
    getSecondsUntilPacificMidnight: getSecondsUntilPacificMidnight,
    getSecondsUntilUtcMidnight: getSecondsUntilUtcMidnight,
    markModelDailyExhausted: markModelDailyExhausted,
    isModelDailyExhausted: isModelDailyExhausted,
    clearModelBans: clearModelBans,
    discoverAvailableModels: discoverAvailableModels,
    getDynamicModelLadder: getDynamicModelLadder,
    callGeminiAPI: callGeminiAPI,
    createTokenBudget: createTokenBudget,
    getSessionTokenUsage: getSessionTokenUsage,
    resetSessionTokenBudget: resetSessionTokenBudget
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = GeminiFleet;
}
