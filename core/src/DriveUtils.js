/**
 * DriveUtils.js — Safe Drive Operations, Recursive BFS Traversal & ID Utilities
 * Part of SparkCore (Google Apps Script Shared Library)
 *
 * Provides battle-tested utilities that avoid classic Apps Script traps:
 * - Safe Google Doc creation without MIME type errors
 * - Robust recursive BFS folder traversal with loop protection and budget guards
 * - Accurate 25+ character Drive File ID extraction from full URLs
 * - Safe text snippet extraction that avoids raw PDF binary context blowup
 */

var DriveUtils = (function() {
  /**
   * Extracts a 25+ character Google Drive File/Folder ID from a URL or raw ID string.
   */
  function extractFileId(urlOrId) {
    if (!urlOrId || typeof urlOrId !== "string") {
      return null;
    }
    const match = urlOrId.match(/([-\w]{25,})/);
    return match ? match[1] : null;
  }

  /**
   * Safely creates a Google Doc in a designated Drive folder.
   * Resolves the trap where DriveApp.Folder.createFile(name, content, MimeType.GOOGLE_DOCS)
   * throws "Invalid argument: mimeType".
   */
  function createDocInFolder(name, content, targetFolder) {
    if (typeof DocumentApp === "undefined") {
      throw new Error("DocumentApp service is not available in current context");
    }

    const doc = DocumentApp.create(name);
    if (content) {
      doc.getBody().setText(content);
    }
    doc.saveAndClose();

    let file = null;
    if (typeof DriveApp !== "undefined") {
      file = DriveApp.getFileById(doc.getId());
      if (targetFolder) {
        let destFolder = targetFolder;
        if (typeof targetFolder === "string" && typeof DriveApp.getFolderById === "function") {
          destFolder = DriveApp.getFolderById(targetFolder);
        }
        if (destFolder) {
          if (typeof file.moveTo === "function") {
            file.moveTo(destFolder);
          } else if (typeof destFolder.addFile === "function") {
            destFolder.addFile(file);
            try {
              DriveApp.getRootFolder().removeFile(file);
            } catch (e) {
              if (typeof Logger !== "undefined") {
                Logger.log("[WARN] Failed to remove file from root folder: " + e.toString());
              }
            }
          }
        }
      }
    }

    return file || { getId: function() { return doc.getId(); }, getName: function() { return name; } };
  }

  /**
   * Recursive Breadth-First Search (BFS) crawler across nested Google Drive folders.
   * Includes visited-set loop detection and execution budget supervisor checks.
   *
   * @param {Folder|string} rootFolder - Drive Folder object or folder ID.
   * @param {Object} options - { maxDepth: 10, maxFiles: 500, isTimeExpiring: fn, mimeTypeFilter: [] }
   * @returns {Array<File>} Discovered files
   */
  function crawlFolderTree(rootFolder, options) {
    options = options || {};
    const maxDepth = typeof options.maxDepth === "number" ? options.maxDepth : 10;
    const maxFiles = typeof options.maxFiles === "number" ? options.maxFiles : 500;
    const isTimeExpiring = typeof options.isTimeExpiring === "function" ? options.isTimeExpiring : function() { return false; };
    const mimeFilter = options.mimeTypeFilter ? (Array.isArray(options.mimeTypeFilter) ? options.mimeTypeFilter : [options.mimeTypeFilter]) : null;

    let folderObj = rootFolder;
    if (typeof rootFolder === "string" && typeof DriveApp !== "undefined") {
      folderObj = DriveApp.getFolderById(rootFolder);
    }

    if (!folderObj || typeof folderObj.getId !== "function") {
      throw new Error("Invalid root folder provided for traversal");
    }

    const discoveredFiles = [];
    const visitedFolderIds = new Set();
    const queue = [{ folder: folderObj, depth: 0 }];

    while (queue.length > 0) {
      if (isTimeExpiring()) {
        if (typeof Logger !== "undefined") {
          Logger.log("[WARN] Folder traversal halted early due to execution budget expiration.");
        }
        break;
      }
      if (discoveredFiles.length >= maxFiles) {
        break;
      }

      const current = queue.shift();
      const folderId = current.folder.getId();

      if (visitedFolderIds.has(folderId)) {
        continue; // Cycle detection
      }
      visitedFolderIds.add(folderId);

      // Collect files in current folder
      try {
        const fileIter = current.folder.getFiles();
        while (fileIter.hasNext()) {
          if (isTimeExpiring() || discoveredFiles.length >= maxFiles) break;
          const file = fileIter.next();
          if (mimeFilter) {
            const mime = file.getMimeType();
            if (mimeFilter.includes(mime)) {
              discoveredFiles.push(file);
            }
          } else {
            discoveredFiles.push(file);
          }
        }
      } catch (e) {
        if (typeof Logger !== "undefined") {
          Logger.log('[WARN] Error reading files in folder "' + folderId + '": ' + e.toString());
        }
      }

      // Discover child folders if below maxDepth
      if (current.depth < maxDepth) {
        try {
          const subFolderIter = current.folder.getFolders();
          while (subFolderIter.hasNext()) {
            if (isTimeExpiring()) break;
            const subFolder = subFolderIter.next();
            if (!visitedFolderIds.has(subFolder.getId())) {
              queue.push({ folder: subFolder, depth: current.depth + 1 });
            }
          }
        } catch (e) {
          if (typeof Logger !== "undefined") {
            Logger.log('[WARN] Error reading subfolders in folder "' + folderId + '": ' + e.toString());
          }
        }
      }
    }

    return discoveredFiles;
  }

  /**
   * Safely extracts text from a Drive file for LLM processing, avoiding raw PDF byte blowup.
   */
  function extractFileTextSnippet(file, wordLimit) {
    wordLimit = wordLimit || 1500;
    if (!file || typeof file.getMimeType !== "function") {
      return "";
    }

    const mime = file.getMimeType();
    let text = "";

    try {
      if (typeof MimeType !== "undefined" && mime === MimeType.GOOGLE_DOCS) {
        if (typeof DocumentApp !== "undefined") {
          text = DocumentApp.openById(file.getId()).getBody().getText();
        }
      } else if (
        (typeof MimeType !== "undefined" && mime === MimeType.GOOGLE_SLIDES) ||
        mime === "application/vnd.google-apps.presentation"
      ) {
        if (typeof SlidesApp !== "undefined") {
          const pres = SlidesApp.openById(file.getId());
          const slides = pres.getSlides();
          const slideTexts = [];
          for (let s = 0; s < slides.length; s++) {
            const shapes = slides[s].getShapes();
            for (let sh = 0; sh < shapes.length; sh++) {
              const shapeText = shapes[sh].getText();
              if (shapeText) slideTexts.push(shapeText.asString());
            }
          }
          text = slideTexts.join("\n");
        }
      } else if (mime === "application/pdf") {
        // Warning: Avoid getBlob().getDataAsString() on PDFs as it dumps unparsed binary streams.
        // Fall back cleanly to the file's name.
        text = typeof file.getName === "function" ? file.getName() : "PDF Document";
      } else if (
        mime.includes("text") ||
        mime === "application/json" ||
        mime === "application/javascript" ||
        mime.includes("csv")
      ) {
        text = file.getBlob().getDataAsString();
      } else {
        text = typeof file.getName === "function" ? file.getName() : "[Non-text file: (" + mime + ")]";
      }
    } catch (e) {
      const fileId = typeof file.getId === "function" ? file.getId() : (typeof file.getName === "function" ? file.getName() : "unknown");
      if (typeof Logger !== "undefined") {
        Logger.log('[WARN] Text extraction failed for file "' + fileId + '": ' + e.toString());
      }
      text = typeof file.getName === "function" ? file.getName() : "[Text extraction failed: " + e.toString() + "]";
    }

    // Heap-safe word splitting: pre-slice sample window to avoid V8 heap OOM on large docs
    const sampleWindowLimit = Math.max(1000, (wordLimit || 100) * 30);
    const sampleWindow = text.length > sampleWindowLimit ? text.substring(0, sampleWindowLimit) : text;
    const words = sampleWindow.split(/\s+/).filter(Boolean);

    if (words.length > wordLimit || text.length > sampleWindowLimit) {
      return words.slice(0, wordLimit).join(" ") + "\n... [TRUNCATED at " + wordLimit + " words]";
    }
    return text;
  }

  /**
   * Retrieves the primary parent folder ID of a Drive file, or returns 'root'.
   *
   * @param {File} file - DriveApp File instance
   * @returns {string} Folder ID or 'root'
   */
  function getPrimaryParentId(file) {
    if (!file || typeof file.getParents !== "function") return "root";
    try {
      const parents = file.getParents();
      return parents && parents.hasNext() ? parents.next().getId() : "root";
    } catch (e) {
      if (typeof Logger !== "undefined") {
        Logger.log("[WARN] Failed to resolve primary parent ID: " + e.toString());
      }
      return "root";
    }
  }

  const _folderExclusionCache = new Map();

  function _getExcludedCache(excludedFolderIds) {
    const key = excludedFolderIds.slice().sort().join(",");
    if (!_folderExclusionCache.has(key)) {
      _folderExclusionCache.set(key, new Map());
    }
    return _folderExclusionCache.get(key);
  }

  function _isFolderOrAncestorExcluded(folder, excludedSet, cache, visited) {
    if (!folder || typeof folder.getId !== "function") return false;
    let folderId;
    try {
      folderId = folder.getId();
    } catch (e) {
      if (typeof Logger !== "undefined") {
        Logger.log("[WARN] Failed to read folder ID during exclusion check: " + e.toString());
      }
      return false;
    }
    if (!folderId || folderId === "root") return false;
    if (cache.has(folderId)) return cache.get(folderId);
    if (visited.has(folderId)) return false;
    visited.add(folderId);

    if (excludedSet.has(folderId)) {
      cache.set(folderId, true);
      return true;
    }

    let parentReadFailed = false;
    if (typeof folder.getParents === "function") {
      try {
        const parents = folder.getParents();
        while (parents && parents.hasNext()) {
          const ancestor = parents.next();
          if (_isFolderOrAncestorExcluded(ancestor, excludedSet, cache, visited)) {
            cache.set(folderId, true);
            return true;
          }
        }
      } catch (e) {
        parentReadFailed = true;
        if (typeof Logger !== "undefined") {
          Logger.log('[WARN] Failed to read parents for folder "' + folderId + '": ' + e.toString());
        }
      }
    }

    if (!parentReadFailed) {
      cache.set(folderId, false);
    }
    return false;
  }

  /**
   * Checks whether a file resides within any of the excluded folder IDs
   * or any of their nested subfolders (walking ancestor folders upward).
   * Results are cached per execution and guarded against cycles and 'root'.
   *
   * @param {File} file - DriveApp File instance
   * @param {Array<string>} excludedFolderIds - List of folder IDs to skip
   * @returns {boolean} True if any parent or ancestor matches an excluded folder ID
   */
  function isFolderExcluded(file, excludedFolderIds) {
    if (!excludedFolderIds || !Array.isArray(excludedFolderIds) || excludedFolderIds.length === 0) return false;
    if (!file || typeof file.getParents !== "function") return false;
    const excludedSet = new Set(excludedFolderIds);
    const cache = _getExcludedCache(excludedFolderIds);
    const visited = new Set();
    try {
      const parents = file.getParents();
      while (parents && parents.hasNext()) {
        const parent = parents.next();
        if (_isFolderOrAncestorExcluded(parent, excludedSet, cache, visited)) return true;
      }
    } catch (e) {
      if (typeof Logger !== "undefined") {
        Logger.log("[WARN] Failed to read file parents during exclusion check: " + e.toString());
      }
    }
    return false;
  }

  /**
   * Checks whether a file or document title contains any blacklisted keywords (case-insensitive).
   *
   * @param {string} title - Document title or filename
   * @param {Array<string>} keywords - Array of keyword substrings to reject
   * @returns {boolean} True if title matches an excluded keyword
   */
  function isTitleExcluded(title, keywords) {
    if (!title || !keywords || !Array.isArray(keywords) || keywords.length === 0) return false;
    const lower = String(title).toLowerCase();
    for (let i = 0; i < keywords.length; i++) {
      const kw = String(keywords[i] || "").toLowerCase().trim();
      if (kw && lower.includes(kw)) return true;
    }
    return false;
  }

  return {
    extractFileId: extractFileId,
    createDocInFolder: createDocInFolder,
    crawlFolderTree: crawlFolderTree,
    extractFileTextSnippet: extractFileTextSnippet,
    getPrimaryParentId: getPrimaryParentId,
    isFolderExcluded: isFolderExcluded,
    isTitleExcluded: isTitleExcluded
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = DriveUtils;
}
