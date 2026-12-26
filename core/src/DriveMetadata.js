/**
 * DriveMetadata.js — Schema v1 JSONL Direct-to-Storage Metadata Management
 * Part of SparkCore (Google Apps Script Shared Library)
 *
 * Persists machine-readable JSONL metadata directly in Google Drive file descriptions,
 * enabling zero-token pre-flight screening and persistent taxonomy tagging without external databases.
 */

var DriveMetadata = (function() {
  var CONTRACTS = (typeof require !== "undefined") ? (function() {
    try {
      return require("../../contracts.json");
    } catch (_e) {
      return null;
    }
  })() : null;
  const SCHEMA_VERSION = (CONTRACTS && typeof CONTRACTS.schema_v === "number") ? CONTRACTS.schema_v : 1;
  const MAX_DESCRIPTION_LENGTH = (CONTRACTS && typeof CONTRACTS.max_description_chars === "number") ? CONTRACTS.max_description_chars : 1024;

  /**
   * Safely parses a Schema v1 JSONL payload from a file's description string.
   * Returns null if the description does not contain valid metadata.
   */
  function parseMetadata(description) {
    if (!description || typeof description !== "string") {
      return null;
    }

    const trimmed = description.trim();
    if (!trimmed.includes('"schema_v"')) {
      return null;
    }

    try {
      // Find JSON object bounds in case description has surrounding text
      const firstBrace = trimmed.indexOf("{");
      const lastBrace = trimmed.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        const jsonStr = trimmed.substring(firstBrace, lastBrace + 1);
        const parsed = JSON.parse(jsonStr);
        if (typeof parsed === "object" && parsed !== null && parsed.schema_v === SCHEMA_VERSION) {
          return parsed;
        }
      }
    } catch (e) {
      if (typeof Logger !== "undefined") {
        Logger.log("[WARN] Failed to parse Drive metadata JSON: " + e.toString());
      }
    }

    return null;
  }

  /**
   * Serializes a metadata object into a compact, single-line Schema v1 JSON string.
   * Guarantees length <= 1024 bytes (Google Drive API limit).
   */
  function formatMetadata(data) {
    if (!data || typeof data !== "object") {
      throw new Error("Metadata must be a non-null object");
    }

    const payload = Object.assign({}, data);
    if (Array.isArray(data.tags)) {
      payload.tags = data.tags.slice();
    }
    if (!payload.schema_v) {
      payload.schema_v = SCHEMA_VERSION;
    }
    if (!payload.updated_at) {
      payload.updated_at = new Date().toISOString();
    }

    let jsonStr = JSON.stringify(payload);
    if (jsonStr.length > MAX_DESCRIPTION_LENGTH) {
      // If payload exceeds 1024 chars, trim tags array to fit (down to 0 tags if needed)
      if (Array.isArray(payload.tags) && payload.tags.length > 0) {
        while (payload.tags.length > 0 && jsonStr.length > MAX_DESCRIPTION_LENGTH) {
          payload.tags.pop();
          jsonStr = JSON.stringify(payload);
        }
      }
    }

    if (jsonStr.length > MAX_DESCRIPTION_LENGTH) {
      throw new Error("Metadata exceeds Google Drive description limit (" + jsonStr.length + " > " + MAX_DESCRIPTION_LENGTH + " chars)");
    }

    return jsonStr;
  }

  /**
   * Zero-token pre-flight check: determines if a file has already been classified.
   * Accepts either a Drive file object or a raw description string.
   */
  function isAlreadyClassified(fileOrDescription) {
    let desc = "";
    if (fileOrDescription && typeof fileOrDescription.getDescription === "function") {
      desc = fileOrDescription.getDescription() || "";
    } else if (typeof fileOrDescription === "string") {
      desc = fileOrDescription;
    } else {
      return false;
    }

    return desc.includes('"schema_v"');
  }

  /**
   * Writes Schema v1 metadata to a Google Drive file's description, merging with any existing
   * Schema v1 JSONL metadata and deduplicating merged tags + optional extraTags.
   * Leverages Advanced Drive Service (Drive.Files.patch) if available, falling back to DriveApp.
   */
  function updateFileMetadata(fileOrId, metadata, extraTags) {
    if (!metadata || typeof metadata !== "object") {
      throw new Error("Metadata must be a non-null object");
    }

    let fileId = "";
    let fileObj = null;

    if (typeof fileOrId === "string") {
      fileId = fileOrId;
      if (typeof DriveApp !== "undefined") {
        fileObj = DriveApp.getFileById(fileId);
      }
    } else if (fileOrId && typeof fileOrId.getId === "function") {
      fileObj = fileOrId;
      fileId = fileObj.getId();
    } else {
      throw new Error("Invalid fileOrId parameter: expected Drive file object or ID string");
    }

    // Read existing Schema v1 metadata (if present) so we merge instead of wiping prior fields
    let existing = {};
    try {
      const existingDesc = fileObj && typeof fileObj.getDescription === "function"
        ? (fileObj.getDescription() || "")
        : "";
      const parsedExisting = parseMetadata(existingDesc);
      if (parsedExisting) {
        existing = parsedExisting;
      }
    } catch (e) {
      if (typeof Logger !== "undefined") {
        Logger.log("[WARN] Failed to read existing Drive metadata for file " + fileId + ": " + e.toString());
      }
    }

    const merged = Object.assign({}, existing, metadata);
    const hasTagInput = Array.isArray(existing.tags) || Array.isArray(metadata.tags) || Array.isArray(extraTags);
    if (hasTagInput) {
      const mergedTags = [];
      const addUnique = function(list) {
        if (!Array.isArray(list)) return;
        list.forEach(function(t) {
          if (t && mergedTags.indexOf(t) === -1) {
            mergedTags.push(t);
          }
        });
      };
      addUnique(existing.tags);
      addUnique(metadata.tags);
      addUnique(extraTags);
      merged.tags = mergedTags;
    }

    // Refresh updated_at unless explicitly supplied in this update call
    if (!metadata.updated_at) {
      merged.updated_at = new Date().toISOString();
    }

    const formatted = formatMetadata(merged);

    // Try Advanced Drive API v2 (patch) or v3 (update) first for atomic update
    try {
      if (typeof Drive !== "undefined" && Drive.Files) {
        if (typeof Drive.Files.patch === "function") {
          Drive.Files.patch({ description: formatted }, fileId);
          return formatted;
        }
        if (typeof Drive.Files.update === "function") {
          Drive.Files.update({ description: formatted }, fileId);
          return formatted;
        }
      }
    } catch (e) {
      if (typeof Logger !== "undefined") {
        Logger.log("[WARN] Drive.Files metadata update failed, falling back to DriveApp: " + e.toString());
      }
    }

    // Standard DriveApp fallback
    if (fileObj && typeof fileObj.setDescription === "function") {
      fileObj.setDescription(formatted);
      return formatted;
    }

    throw new Error("Unable to update description for file: " + fileId);
  }

  /**
   * Stamps a Drive file as AI-generated in its Schema v1 JSONL description (preserving existing metadata).
   */
  function tagAsAiGenerated(fileOrId, generatorName, extraTags) {
    const aiTags = ["AI-Generated"].concat(Array.isArray(extraTags) ? extraTags : []);
    return updateFileMetadata(
      fileOrId,
      {
        schema_v: SCHEMA_VERSION,
        author_type: "ai_generated",
        generator: generatorName || "gemini_auto",
        tagged_at: new Date().toISOString()
      },
      aiTags
    );
  }

  /**
   * Zero-token pre-flight check: determines if a file is tagged as AI-generated in its JSONL description.
   * Accepts either a Drive file object or a raw description string.
   */
  function isAiTaggedInDescription(fileOrDescription) {
    let desc = "";
    if (fileOrDescription && typeof fileOrDescription.getDescription === "function") {
      desc = fileOrDescription.getDescription() || "";
    } else if (typeof fileOrDescription === "string") {
      desc = fileOrDescription;
    } else {
      return false;
    }

    const trimmed = desc.trim();
    if (!trimmed.startsWith("{")) {
      return false;
    }

    try {
      const meta = JSON.parse(trimmed);
      return (
        meta.author_type === "ai_generated" ||
        meta.ai_generated === true ||
        (Array.isArray(meta.tags) && meta.tags.indexOf("AI-Generated") !== -1)
      );
    } catch (_e) {
      return false;
    }
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    MAX_DESCRIPTION_LENGTH: MAX_DESCRIPTION_LENGTH,
    parseMetadata: parseMetadata,
    formatMetadata: formatMetadata,
    isAlreadyClassified: isAlreadyClassified,
    updateFileMetadata: updateFileMetadata,
    tagAsAiGenerated: tagAsAiGenerated,
    isAiTaggedInDescription: isAiTaggedInDescription
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = DriveMetadata;
}
