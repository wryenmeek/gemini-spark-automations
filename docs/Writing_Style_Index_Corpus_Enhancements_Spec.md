# **Writing Style Index — Corpus Pipeline Enhancements Specification**

* Document ID: Writing\_Style\_Index\_Corpus\_Enhancements\_Spec.md  
* Target Repository: gemini-spark-automations ([https\://github.com/wryenmeek/gemini-spark-automations](https://github.com/wryenmeek/gemini-spark-automations)) — projects/writing-style-index/  
* Target Spreadsheet: Writing Style & Tone Reference Index ([https\://docs.google.com/spreadsheets/d/1HPY3pKrgzeJr1FMLiK\_UNyNJcfPTanJoPRL3ikF\_nA8/edit](https://docs.google.com/spreadsheets/d/1HPY3pKrgzeJr1FMLiK_UNyNJcfPTanJoPRL3ikF_nA8/edit))  
* Related System Code Doc: Writing\_Style\_Index\_Automation\_Code.gs.md ([https\://docs.google.com/document/d/1vLxrT-IdxoSXEYNRTHK05DobNn6ZStVdrERm8gIFu7Q/edit](https://docs.google.com/document/d/1vLxrT-IdxoSXEYNRTHK05DobNn6ZStVdrERm8gIFu7Q/edit))  
* Status: Proposed Specification  
* Date: December 15, 2026  
* Provenance: spark-provenance: ai\_generated

# **1\. Executive Summary & Architectural Comparison**

This specification defines how to port proven capabilities from the 2017–2026 Writing Style Corpus pipeline (Code.gs.txt v3.1, analyze\_weighted\_style\_corpus.py, and Voice Card synthesis) into the production projects/writing-style-index/ automation in gemini-spark-automations.

The two systems solve complementary halves of personal voice modeling:

* Existing writing-style-index (v2.2): An incremental, daily-synced, Gemini-classified qualitative reference library indexing Docs and Slides by Audience, Topic, Style, Tone, and exemplary quotes, with human-in-the-loop Review\_Queue and Rule 1 GenAI screening.  
* Writing Style Corpus (v3.1 \+ Python): A stratified, statistically weighted stylometry engine covering 5 modalities (Gmail Sent, Docs, Slides, Sheets prose, Drive Comments/Replies) that computes deterministic lexical/punctuation metrics and distills them into empirical Voice Cards.

| Dimension | Writing Style Corpus (v3.1 \+ Python) | Existing writing-style-index (v2.2) |
| :---- | :---- | :---- |
| Goal & Output | Longitudinal style measurement (2017–2026) and empirical Voice Cards with quantitative thresholds | Daily-synced Master Index of qualitative Audience, Topic, Style, Tone, and quotes |
| Modalities | 5 modalities: Gmail Sent, Docs, Slides (incl. speaker notes), Sheets prose, Drive Comments/Replies | 2 modalities: Google Docs and Google Slides |
| Coverage | Cochran FPC stratified random sample per quarter \+ Horvitz-Thompson IPW weighting | Exhaustive recency-delta \+ historical backfill (BATCH\_SIZE: 10\) |
| Authorship Check | 3-pass Drive v3 scan using modifiedByMeTime, lastModifyingUser, and Drive.Revisions.list | Binary editor check (file.getEditors().length \=== 0 auto-indexes; otherwise Review\_Queue) |
| Text Extraction | Multi-tab doc.getTabs(), email reply/quote/signature stripping, comment unclipping | DocumentApp.getBody() and SlidesApp shapes |
| Analysis Method | Zero-LLM deterministic regex/NLP metrics \+ Taylor-linearized 95% CIs | Gemini classification \+ hasAiProvenanceMarker / Rule 1 GenAI screening |

# **2\. Prioritized Enhancement Roadmap**

## **Phase 1: Low-Risk GAS Extraction, Safety & Backfill Upgrades (Immediate)**

1. Multi-Tab Google Docs Extraction (extractFileText)  
   * Current gap: DocumentApp.openById(fileId).getBody().getText() only reads the primary tab and misses content in secondary tabs on newer multi-tab Google Docs.  
   * Change: Port the recursive collectTabs(doc.getTabs()) traversal from Code.gs.txt into extractFileText(), concatenating tab titles/text up to config.MAX\_TEXT\_LENGTH with fallback to getBody().getText() if getTabs() is unavailable.  
   * Verification: Unit test in bun test mocking multi-tab DocumentApp structures and verifying secondary tab prose is captured.  
2. Google Slides Speaker Notes & Table Extraction (extractFileText)  
   * Current gap: extractFileText() iterates slide.getShapes() only, missing speaker notes and table cells.  
   * Change: Extract slide.getTables() cell text (pipe-delimited) and slide.getNotesPage().getSpeakerNotesShape().getText().asString() prefixed with \[Speaker Notes\]:.  
3. Formula-Injection Guard for Sheet Writes (appendRowsInBatch / SparkCore.batchAppendRows)  
   * Current gap: Writing arbitrary Drive/email prose into Sheets without formatting allows strings starting with \=, \+, \-, or @ to be evaluated as formulas.  
   * Change: Apply .setNumberFormat('@') (Plain Text) to target text ranges prior to .setValues(rows) when appending untrusted text.  
4. Self-Referential & Calendar Auto-Reply Exclusions  
   * Current gap: EXCLUDED\_TITLE\_KEYWORDS does not explicitly block generated style guides or corpus exports if saved outside excluded folders.  
   * Change: Add self-referential title prefixes (e.g., 'writing style guide \- voice card', '2017–2026 workspace corpus sample') to EXCLUDED\_TITLE\_KEYWORDS, and exclude calendar invite auto-replies ('Accepted:', 'Declined:', 'Tentative:') when Gmail ingestion is enabled.  
5. 1-Minute Continuation Triggers for Historical Backfill  
   * Current gap: When scanAndIndexWritingSamples() hits budget.isTimeExpiring() (MAX\_RUN\_TIME\_MS: 240000\) or BATCH\_SIZE during historical backfill, remaining files wait 24 hours for the next daily 6 AM trigger.  
   * Change: Store backfill cursor state in PropertiesService and schedule a one-off continuation trigger via ScriptApp.newTrigger('scanAndIndexWritingSamples').timeBased().after(60 \* 1000).create() when backlog remains and quota is not exhausted, cleaning up stale continuation triggers on completion.

## **Phase 2: Revision-Based Co-Authorship Verification**

* Current gap: scanAndIndexWritingSamples() uses file.getEditors().length \=== 0 as a proxy for sole authorship, routing every shared file to Review\_Queue even when Wryen is the sole or primary editor.  
* Change: Enable Drive API v3 advanced service checks to inspect modifiedByMeTime, lastModifyingUser, and Drive.Revisions.list (checking revision lastModifyingUser.emailAddress against config.PRIMARY\_USER\_EMAIL).  
* Routing policy:  
  * Owned by Wryen \+ no external revisions \-\> eligible for auto-indexing (if confidence \>= 0.90 and \!hasAmbiguity).  
  * Non-owned or co-edited with verified Wryen revisions \-\> route to Review\_Queue with authorship metadata rather than blanket rejection.  
  * Non-owned with zero Wryen revisions \-\> reject under Rule 2\.

## **Phase 3: Multi-Modality Expansion (Gmail Sent & Drive Comments/Replies)**

* Motivation: Docs and Slides skew formal; Gmail Sent and Drive Comments/Replies capture unfiltered, high-signal conversational and executive-triage voice needed by wryen-slack-emulator and email-writing-style.  
* Gmail Sent Ingestion:  
  * Query in:sent excluding calendar replies and automated notifications.  
  * Select the specific user-authored message matching the activity timestamp.  
  * Strip reply headers (On ... wrote:), inline \> quotes, forwarded blocks, \-- signatures, and mobile footers (Sent from my iPhone / Android) before word-count and classification checks.  
* Drive Comments & Replies Ingestion:  
  * Fetch unclipped comment/reply bodies via Drive.Comments.get / Drive.Replies.get (skipping empty resolve/reopen actions), supplemented by Gmail notification backfill (comments-noreply@docs.google.com).  
* Sheets Prose Extraction (Optional):  
  * Extract multi-word prose cells (\>= 3 words, filtering URLs, numbers, and currency) and cell notes across up to 8 tabs per spreadsheet.  
* Schema extension: Add a Modality column (Doc, Slides, Email, Comment, Sheet) to Master Index and Review\_Queue (or backfill existing rows as Doc/Slides).

## **Phase 4: Deterministic Stylometry & Living Voice Card Synthesis**

* Zero-LLM Feature Extraction (porting analyze\_weighted\_style\_corpus.py logic):  
  * Compute deterministic style metrics on every clean-extracted Master Index sample (either in GAS or via a companion Python script in projects/writing-style-index/):  
    * Structural & Opening/Closing: Zero\_Greeting\_Pct, BLUF\_or\_TLDR\_Pct, Bullet\_or\_Numbered\_List\_Pct, Casual\_Thanks\_Closing\_Pct, Formal\_Signature\_Pct, Inline\_Artifact\_or\_Link\_Pct.  
    * Punctuation & Lexical: Spaced\_Hyphens\_per\_100w, Em\_Dashes\_per\_100w, Pop\_Ampersand\_Ratio (& vs and), Contractions\_per\_100w, Mean\_Sentence\_Words, Question\_Sentences\_Pct, Exclamations\_per\_100w, Cliche\_Violation\_Pct.  
* Statistical Weighting & Drift Tracking:  
  * When aggregating across uneven quarterly/modality volumes, apply Cochran finite-population correction and Horvitz-Thompson inverse-probability weighting (w\_h \= N\_h / n\_eff,h) with Taylor-linearized 95% confidence intervals across By\_Quarter, By\_Modality, By\_Year, and By\_Year\_Modality views.  
* Living Voice Card Output:  
  * Classify traits appearing at \>= 25% prevalence across \>= 2 quarters as Core Voice Profile rules, and traits \< 25% as Conditional/Situational Register rules.  
  * Export/refresh a concise Voice Card summary tab in Writing Style & Tone Reference Index (and optionally a Drive Doc) for direct consumption by Gemini Spark skills.

# **3\. Implementation Guardrails, Testing & Deployment**

1. Monorepo Governance: All code changes must be authored in /Users/wryen/Documents/GitHub/gemini-spark-automations under projects/writing-style-index/ (and shared helpers under core/src/ in SparkCore). Never edit directly in the Apps Script web IDE.  
2. Testing & Architecture Checks: Every phase must include TDD unit tests validated via bun test (including test/architecture.test.ts GAS library-proxy guardrails) and pass .git/hooks/pre-commit before pushing to origin/main.  
3. Deployment & Documentation Triad: Deploy via clasp push from inside the monorepo, update Writing\_Style\_Index\_Automation\_Code.gs.md and operational QA docs, and register this spec in 00\_GEMINI\_SPARK\_INDEX.md.  
4. AI Provenance Compliance: Any generated Voice Card Docs or system specs saved to Drive must retain the spark-provenance: ai\_generated marker so writing-style-index excludes them zero-token under Rule 1\.

spark-provenance: ai\_generated