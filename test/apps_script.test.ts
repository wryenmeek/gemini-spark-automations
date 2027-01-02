import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import {
  createCacheServiceMock,
  createGeminiCandidateResponse,
  createHttpResponse,
  createLoggerMock,
  createPropertiesServiceMock,
  createSessionMock,
  createUrlFetchAppMock,
  createUtilitiesMock,
} from "./helpers/gas_mocks";

const projectsDir = path.join(import.meta.dir, "..", "projects");
const coreDir = path.join(import.meta.dir, "..", "core", "src");
const coreFiles = [
  "GeminiFleet.js",
  "DriveMetadata.js",
  "DriveUtils.js",
  "SheetKit.js",
  "Harness.js",
  "SparkCore.js",
];

const coreCodeMap: Record<string, string> = {};
for (const file of coreFiles) {
  coreCodeMap[file] = fs.readFileSync(path.join(coreDir, file), "utf-8");
}

function loadGasContext(projectFolder: string, mocks: Record<string, any> = {}) {
  const codePath = path.join(projectsDir, projectFolder, "Code.js");
  const code = fs.readFileSync(codePath, "utf-8");
  const logger = createLoggerMock();
  const cacheService = createCacheServiceMock();
  const propertiesService = createPropertiesServiceMock();

  const context: Record<string, any> = {
    Logger: logger,
    Utilities: createUtilitiesMock({
      formatDate: (_d, _tz, fmt) => (fmt === "yyyy-MM-dd" ? "2026-10-30" : "2026-10-30"),
    }),
    CacheService: cacheService,
    PropertiesService: propertiesService,
    Session: createSessionMock({ timeZone: "America/New_York", email: "wryenmeek@gmail.com" }),
    MimeType: {
      GOOGLE_DOCS: "application/vnd.google-apps.document",
      GOOGLE_SLIDES: "application/vnd.google-apps.presentation",
      PDF: "application/pdf",
    },
    DocumentApp: {
      ParagraphHeading: { HEADING2: "HEADING2" },
    },
    console,
    Date,
    Set,
    Map,
    JSON,
    Math,
    RegExp,
    parseFloat,
    parseInt,
    String,
    Number,
    Boolean,
    Array,
    Object,
    Error,
    ...mocks,
  };
  vm.createContext(context);
  for (const file of coreFiles) {
    vm.runInContext(coreCodeMap[file]!, context);
  }
  vm.runInContext(code, context);
  return { context, logs: logger.logs };
}

describe("1. Financial Receipts Ingestion (Code.js)", () => {
  test("extractReceiptMetadata parses SOP vendors and disqualifies surveys/pickup alerts", () => {
    const { context } = loadGasContext("receipts-ingestion");

    // 1. Disqualified Home Depot pickup survey
    const disqualifiedMsg = {
      getFrom: () => "homedepot@order.homedepot.com",
      getSubject: () => "Pickup complete, enjoy your order!",
      getPlainBody: () => "Total Paid: $45.00",
      getDate: () => new Date("2026-10-15T12:00:00Z"),
    };
    const res1 = context.extractReceiptMetadata(disqualifiedMsg);
    expect(res1.disqualified).toBe(true);

    // 2. Qualified Labcorp payment
    const labcorpMsg = {
      getFrom: () => "billing@labcorp.com",
      getSubject: () => "Labcorp Payment Confirmation",
      getPlainBody: () => "Thank you. Confirmation Number: 20261015ABC\nAmount Paid: $24.50\nVisa ending in 5763",
      getDate: () => new Date("2026-10-15T12:00:00Z"),
    };
    const res2 = context.extractReceiptMetadata(labcorpMsg);
    expect(res2.disqualified).toBe(false);
    expect(res2.merchant).toBe("Labcorp (Laboratory Corporation of America)");
    expect(res2.category).toBe("Healthcare / Medical");
    expect(res2.amount).toBe(24.5);
    expect(res2.paymentMethod).toBe("Card ending in 5763");
    expect(res2.orderId).toBe("Conf #20261015ABC");

    // 3. Greenville County Vehicle Property Tax
    const taxMsg = {
      getFrom: () => "payments@greenvillecounty.org",
      getSubject: () => "Payment Confirmation",
      getPlainBody: () => "Total Paid: $312.80 using MasterCard .... 2062",
      getDate: () => new Date("2026-09-10T12:00:00Z"),
    };
    const res3 = context.extractReceiptMetadata(taxMsg);
    expect(res3.merchant).toBe("Greenville County Tax Collector");
    expect(res3.amount).toBe(312.8);
    expect(res3.paymentMethod).toBe("Card ending in 2062");
  });

  test("appendRowToSheet maps 10 columns for 2025 and 8 columns for 2026", () => {
    const appendedRows: Record<string, any[][]> = {};
    const { context } = loadGasContext("receipts-ingestion", {
      SpreadsheetApp: {
        openById: (id: string) => ({
          getSheetByName: () => ({
            getLastRow: () => 0,
            getMaxRows: () => 100,
            getMaxColumns: () => 20,
            getRange: () => ({
              setNumberFormat: () => {},
              setValues: (rows: any[][]) => {
                appendedRows[id] = (appendedRows[id] || []).concat(rows);
              },
            }),
            appendRow: (row: any[]) => {
              appendedRows[id] = appendedRows[id] || [];
              appendedRows[id].push(row);
            },
          }),
          getSheets: () => [],
        }),
      },
    });

    const sample2025 = {
      year: 2025,
      merchant: "LEGO System A/S",
      date: "2025-11-01",
      amount: 319.2,
      paymentMethod: "Card ending in 5763",
      category: "Merchandise / Hobbies",
      orderId: "Invoice #1343079835",
      description: "LEGO Receipt",
    };
    context.appendRowToSheet("1BzwXcQpvlSJ1ccdmfOQ8COZ2EIBSDOQ0UP7he73Yj-Q", "LEGO.pdf", sample2025);
    expect(appendedRows["1BzwXcQpvlSJ1ccdmfOQ8COZ2EIBSDOQ0UP7he73Yj-Q"]?.[0]?.length).toBe(10);

    const sample2026 = { ...sample2025, year: 2026, date: "2026-10-01" };
    context.appendRowToSheet("194nQzKDYo0Bt8tfO1P1UBAD-dtDgSb7CWDatv61-ADI", "LEGO_2026.pdf", sample2026);
    expect(appendedRows["194nQzKDYo0Bt8tfO1P1UBAD-dtDgSb7CWDatv61-ADI"]?.[0]?.length).toBe(8);
  });

  test("extractReceiptMetadata parses PlayStation Store, Papa John's, and Audible (INC-001)", () => {
    const { context } = loadGasContext("receipts-ingestion");

    // 1. PlayStation Store ($5.99 Dec 10 purchase with masked PAN Visa 4147********5763)
    const psMsg = {
      getFrom: () => "PlayStation <reply@txn-email.playstation.com>",
      getSubject: () => "Thank You For Your Purchase",
      getPlainBody: () => "Order Number: 787098100027464\nEA Play 1 Month\nSubtotal:\n$5.99\nTax: $0.00\nTotal: $5.99\nVisa 4147********5763: $5.99",
      getDate: () => new Date("2026-12-10T12:00:00Z"),
    };
    const psRes = context.extractReceiptMetadata(psMsg);
    expect(psRes.disqualified).toBe(false);
    expect(psRes.merchant).toBe("PlayStation Store");
    expect(psRes.category).toBe("Entertainment / Gaming & Subscriptions");
    expect(psRes.amount).toBe(5.99);
    expect(psRes.orderId).toBe("Order #787098100027464");
    expect(psRes.paymentMethod).toBe("Card ending in 5763");

    // 2. Papa John's (skips Subtotal $34.46 and captures grand Total $36.87)
    const pjMsg = {
      getFrom: () => "Papa Johns <service@email.papajohns.com>",
      getSubject: () => "Thank you for placing your Papa John’s pizza order 1339241757",
      getPlainBody: () => "Order Number:\n1339241757\nTotal before discounts\n$34.46\nSubtotal\n$34.46\nTax\n$2.41\nTotal\n$36.87",
      getDate: () => new Date("2026-11-24T00:11:39Z"),
    };
    const pjRes = context.extractReceiptMetadata(pjMsg);
    expect(pjRes.disqualified).toBe(false);
    expect(pjRes.merchant).toBe("Papa John's");
    expect(pjRes.category).toBe("Dining / Meals");
    expect(pjRes.amount).toBe(36.87);
    expect(pjRes.orderId).toBe("Order #1339241757");
    expect(pjRes.description).toBe("Online food & dining order");

    // 3. Audible
    const audMsg = {
      getFrom: () => "Audible <donotreply@audible.com>",
      getSubject: () => "Thank you for your Audible purchase",
      getPlainBody: () => "Order Number: D01-4455667-8899001\nAmount Paid: $14.95",
      getDate: () => new Date("2026-12-12T09:00:00Z"),
    };
    const audRes = context.extractReceiptMetadata(audMsg);
    expect(audRes.disqualified).toBe(false);
    expect(audRes.merchant).toBe("Audible, Inc. (Amazon)");
    expect(audRes.category).toBe("Entertainment / Audiobooks");
    expect(audRes.amount).toBe(14.95);
    expect(audRes.orderId).toBe("Order #D01-4455667-8899001");

    // 4. ElevenLabs (via Stripe)
    const elMsg = {
      getFrom: () => "Eleven Labs Inc. <invoice+statements+acct_1M07hSLmdOdiMXBs@stripe.com>",
      getSubject: () => "Your receipt from Eleven Labs Inc. #2689-7145-4683",
      getPlainBody: () =>
        "Eleven Labs Inc. (http://elevenlabs.io)\nReceipt from Eleven Labs Inc. $233.20 Paid on December 14, 2026 with - 5763\nReceipt #2689-7145-4683\nSubtotal $220.00\nSales Tax - South Carolina (6%) $13.20\nTotal $233.20",
      getDate: () => new Date("2026-12-14T14:27:21Z"),
    };
    const elRes = context.extractReceiptMetadata(elMsg);
    expect(elRes.disqualified).toBe(false);
    expect(elRes.merchant).toBe("ElevenLabs");
    expect(elRes.category).toBe("Professional / AI & Software Subscriptions");
    expect(elRes.amount).toBe(233.2);
    expect(elRes.orderId).toBe("Receipt #2689-7145-4683");
    expect(elRes.paymentMethod).toBe("Card ending in 5763");

    // 5. Walmart.com
    const wmMsg = {
      getFrom: () => "Walmart.com <help@walmart.com>",
      getSubject: () => "Thanks for your delivery order, Wryen",
      getPlainBody: () =>
        "Order date: Wed, Dec 16, 2026\nOrder number: #2000155-98099099\nLenovo Chromebook Plus\nOrder total\n$369.94\nPayment method\nEnding in 5763 $369.94",
      getDate: () => new Date("2026-12-16T19:50:08Z"),
    };
    const wmRes = context.extractReceiptMetadata(wmMsg);
    expect(wmRes.disqualified).toBe(false);
    expect(wmRes.merchant).toBe("Walmart.com");
    expect(wmRes.category).toBe("Merchandise / General");
    expect(wmRes.amount).toBe(369.94);
    expect(wmRes.orderId).toBe("Order #2000155-98099099");
    expect(wmRes.paymentMethod).toBe("Card ending in 5763");
  });

  test("extractReceiptMetadata parses GitHub, Inc. receipts, fallback IDs, and punctuation boundaries", () => {
    const { context } = loadGasContext("receipts-ingestion");

    const ghMsg = {
      getFrom: () => "GitHub <noreply@github.com>",
      getSubject: () => "Your GitHub receipt",
      getPlainBody: () =>
        "GitHub, Inc.\nGitHub Pro - year (Dec 28, 2026 - May 9, 2027)\nSubtotal: $17.49 USD\nTax: $1.05 USD\nTotal: $18.54 USD\nVisa 4*** **** **** 9224\nTransaction ID: ch_3UriYyJFr6CCHwIi0U5i8kUi",
      getDate: () => new Date("2026-12-28T18:22:36Z"),
    };
    const ghRes = context.extractReceiptMetadata(ghMsg);
    expect(ghRes.disqualified).toBe(false);
    expect(ghRes.merchant).toBe("GitHub, Inc.");
    expect(ghRes.category).toBe("Professional / Developer Tools & Subscriptions");
    expect(ghRes.amount).toBe(18.54);
    expect(ghRes.orderId).toBe("ch_3UriYyJFr6CCHwIi0U5i8kUi");
    expect(ghRes.paymentMethod).toBe("Card ending in 9224");

    const ghFallbackRes = context.extractReceiptMetadata({
      getFrom: () => "billing@github.com",
      getSubject: () => "GitHub invoice",
      getPlainBody: () => "Receipt #GH-2026-01\nTotal: $10.00 USD\nCard 4147 **** **** 5763",
      getDate: () => new Date("2026-12-28T18:22:36Z"),
    });
    expect(ghFallbackRes.disqualified).toBe(false);
    expect(ghFallbackRes.merchant).toBe("GitHub, Inc.");
    expect(ghFallbackRes.orderId).toBe("GH-2026-01");
    expect(ghFallbackRes.paymentMethod).toBe("Card ending in 5763");

    const ghPunctRes = context.extractReceiptMetadata({
      getFrom: () => "billing@github.com",
      getSubject: () => "GitHub invoice",
      getPlainBody: () => "Thank you (Receipt #12345.).\nTotal: $10.00 USD",
      getDate: () => new Date("2026-12-28T18:22:36Z"),
    });
    expect(ghPunctRes.merchant).toBe("GitHub, Inc.");
    expect(ghPunctRes.orderId).toBe("12345");

    const ghColonEndRes = context.extractReceiptMetadata({
      getFrom: () => "billing@github.com",
      getSubject: () => "GitHub invoice",
      getPlainBody: () => "Receipt #12345: GitHub Pro\nTotal: $10.00 USD",
      getDate: () => new Date("2026-12-28T18:22:36Z"),
    });
    expect(ghColonEndRes.merchant).toBe("GitHub, Inc.");
    expect(ghColonEndRes.orderId).toBe("12345");

    const ghColonHashRes = context.extractReceiptMetadata({
      getFrom: () => "billing@github.com",
      getSubject: () => "GitHub invoice",
      getPlainBody: () => "Order: #12345\nTotal: $9.00 USD",
      getDate: () => new Date("2026-12-28T18:22:36Z"),
    });
    expect(ghColonHashRes.merchant).toBe("GitHub, Inc.");
    expect(ghColonHashRes.orderId).toBe("12345");

    const ghHyphenRes = context.extractReceiptMetadata({
      getFrom: () => "billing@github.com",
      getSubject: () => "GitHub invoice",
      getPlainBody: () => "Receipt Number: -2026\nTotal: $9.00 USD",
      getDate: () => new Date("2026-12-28T18:22:36Z"),
    });
    expect(ghHyphenRes.merchant).toBe("GitHub, Inc.");
    expect(ghHyphenRes.orderId).toBe("");

    const ghProseRes = context.extractReceiptMetadata({
      getFrom: () => "noreply@github.com",
      getSubject: () => "GitHub receipt",
      getPlainBody: () => "Your receipt is below.\nOrder summary attached.\nTotal: $4.00 USD",
      getDate: () => new Date("2026-12-28T18:22:36Z"),
    });
    expect(ghProseRes.merchant).toBe("GitHub, Inc.");
    expect(ghProseRes.orderId).toBe("");
  });

  test("extractReceiptMetadata parses AllPaid columnar/inline layouts and reference edge cases", () => {
    const { context } = loadGasContext("receipts-ingestion");

    const apMsg = {
      getFrom: () => "AllPaid <no-reply@allpaid.com>",
      getSubject: () => "MARRIAGE LICENSE Payment Confirmation",
      getPlainBody: () =>
        "GREENVILLE COUNTY PROBATE COURT\nTRANSACTION REFERENCE #: 53122790\nCARD #: xxxx-xxxx-xxxx-5763\nPAYMENT INFORMATION\nAPPROVAL #:\nPAYMENT AMOUNT:\nSERVICE FEE:\nTOTAL AMOUNT:\n\n02431D\n$50.00\n$2.50\n$52.50\nATTENTION CARDHOLDER:\nRefunds up to $999.00 are processed within 10 business days.",
      getDate: () => new Date("2026-12-30T09:04:14Z"),
    };
    const apRes = context.extractReceiptMetadata(apMsg);
    expect(apRes.disqualified).toBe(false);
    expect(apRes.merchant).toBe("AllPaid / Greenville County Probate Court");
    expect(apRes.category).toBe("Taxes & Government Fees / Marriage License");
    expect(apRes.amount).toBe(52.5);
    expect(apRes.orderId).toBe("Ref #53122790");
    expect(apRes.paymentMethod).toBe("Card ending in 5763");

    const apGenericRes = context.extractReceiptMetadata({
      getFrom: () => "no-reply@allpaid.com",
      getSubject: () => "Court Fee Confirmation",
      getPlainBody: () =>
        "MUNICIPAL COURT\nTRANSACTION REFERENCE #: AB-12345\nPAYMENT AMOUNT: $50.00\nSERVICE FEE: $2.50\nTOTAL AMOUNT: $52.50",
      getDate: () => new Date("2026-12-30T09:04:14Z"),
    });
    expect(apGenericRes.merchant).toBe("AllPaid");
    expect(apGenericRes.category).toBe("Taxes & Government Fees");
    expect(apGenericRes.amount).toBe(52.5);
    expect(apGenericRes.orderId).toBe("Ref #AB-12345");

    // Filler words like NUMBER, NO., or ID must not be captured as the reference ID
    for (const refLine of [
      "TRANSACTION REFERENCE NUMBER: ABC-123",
      "TRANSACTION REFERENCE NO.: ABC-123",
      "TRANSACTION REFERENCE NO. ABC-123",
      "TRANSACTION REFERENCE NO.#ABC-123",
      "TRANSACTION REFERENCE ID: ABC-123",
    ]) {
      const apFillerRes = context.extractReceiptMetadata({
        getFrom: () => "no-reply@allpaid.com",
        getSubject: () => "Payment Confirmation",
        getPlainBody: () => `${refLine}\nTOTAL AMOUNT: $25.00`,
        getDate: () => new Date("2026-12-30T09:04:14Z"),
      });
      expect(apFillerRes.orderId, `failed on: ${refLine}`).toBe("Ref #ABC-123");
    }

    // Columnar fallback without PAYMENT INFORMATION or footer markers ignores earlier amounts
    const apNoHeaderRes = context.extractReceiptMetadata({
      getFrom: () => "no-reply@allpaid.com",
      getSubject: () => "Court Fee Confirmation",
      getPlainBody: () => "Max fine is $500.00.\nTOTAL AMOUNT:\n$50.00\n$2.50\n$52.50",
      getDate: () => new Date("2026-12-30T09:04:14Z"),
    });
    expect(apNoHeaderRes.merchant).toBe("AllPaid");
    expect(apNoHeaderRes.amount).toBe(52.5);

    // Later PAYMENT INFORMATION (e.g. quoted thread) after TOTAL AMOUNT must not override totalIdx slice
    const apQuotedRes = context.extractReceiptMetadata({
      getFrom: () => "no-reply@allpaid.com",
      getSubject: () => "Payment Confirmation",
      getPlainBody: () => "TOTAL AMOUNT:\n$50.00\n$2.50\n$52.50\nATTENTION CARDHOLDER:\n---\nPAYMENT INFORMATION\n$999.00",
      getDate: () => new Date("2026-12-30T09:04:14Z"),
    });
    expect(apQuotedRes.amount).toBe(52.5);

    // SUBTOTAL AMOUNT before TOTAL AMOUNT must not match via substring (\b word boundary)
    const apSubtotalRes = context.extractReceiptMetadata({
      getFrom: () => "no-reply@allpaid.com",
      getSubject: () => "Payment Confirmation",
      getPlainBody: () => "SUBTOTAL AMOUNT: $50.00\nSERVICE FEE: $2.50\nTOTAL AMOUNT: $52.50",
      getDate: () => new Date("2026-12-30T09:04:14Z"),
    });
    expect(apSubtotalRes.amount).toBe(52.5);

    // Columnar layout: SUBTOTAL AMOUNT before TOTAL AMOUNT must not widen totalIdx slice
    const apSubtotalColumnarRes = context.extractReceiptMetadata({
      getFrom: () => "no-reply@allpaid.com",
      getSubject: () => "Payment Confirmation",
      getPlainBody: () => "SUBTOTAL AMOUNT:\n$999.00\nSERVICE FEE:\n$2.50\nTOTAL AMOUNT:\n$50.00\n$2.50\n$52.50",
      getDate: () => new Date("2026-12-30T09:04:14Z"),
    });
    expect(apSubtotalColumnarRes.amount).toBe(52.5);
  });

  test("hasSenderDomain_ blocks spoofed, malformed, and multi-address headers for GitHub and AllPaid", () => {
    const { context } = loadGasContext("receipts-ingestion");
    const spoofedHeaders = [
      "billing@github.com.attacker.com",
      "noreply@allpaid.com.evil.net",
      '"noreply@github.com" <evil@attacker.com>',
      '"no-reply@allpaid.com" <evil@attacker.com>',
      "evil<foo@github.com",
      "evil<foo@allpaid.com",
      '"a@evil.com" <a@evil.com>, <b@github.com>',
      "evil@attacker.com, <no-reply@allpaid.com>",
    ];
    for (const from of spoofedHeaders) {
      const res = context.extractReceiptMetadata({
        getFrom: () => from,
        getSubject: () => "Fake receipt",
        getPlainBody: () => "Total: $10.00",
        getDate: () => new Date("2026-12-30T09:04:14Z"),
      });
      expect(res.merchant, `expected Unknown Merchant for spoofed header: ${from}`).toBe("Unknown Merchant");
    }

    // Trailing word boundary on masked PAN prevents matching first 4 digits of a 5+ digit tail
    const badPan = context.extractReceiptMetadata({
      getFrom: () => "billing@github.com",
      getSubject: () => "Your GitHub receipt",
      getPlainBody: () => "Total: $10.00\nCard 4147 **** **** 57631",
      getDate: () => new Date("2026-12-30T09:04:14Z"),
    });
    expect(badPan.paymentMethod).toBe("Card on file");
  });

  test("extractReceiptMetadata disqualifies Brightree scheduled AutoPAY notices and parses Ogles Oxygen / AdaptHealth paid receipts", () => {
    const { context } = loadGasContext("receipts-ingestion");

    const scheduledMsg = {
      getFrom: () => "Brightree Patient Collections <noreply@brightree.com>",
      getSubject: () => "Your invoice from Ogles Oxygen LLC is scheduled with AutoPAY",
      getPlainBody: () =>
        "An upcoming AutoPAY payment has been scheduled for January 7, 2027. Your Visa Credit ending xxx5763 will be charged $51.91.",
      getDate: () => new Date("2026-12-29T12:00:00Z"),
    };
    expect(context.extractReceiptMetadata(scheduledMsg).disqualified).toBe(true);

    const bodyOnlyScheduledMsg = {
      getFrom: () => "billing@example.com",
      getSubject: () => "Account notification",
      getPlainBody: () =>
        "An upcoming AutoPAY payment has been scheduled for February 1, 2027. Your Visa Credit ending xxx5763 will be charged $42.00.",
      getDate: () => new Date("2026-12-29T12:00:00Z"),
    };
    expect(context.extractReceiptMetadata(bodyOnlyScheduledMsg).disqualified).toBe(true);

    const paidMsg = {
      getFrom: () => "AdaptHealth <noreply@adapthealth.com>",
      getSubject: () => "Payment confirmation",
      getPlainBody: () =>
        "Thank you for your payment to Ogles Oxygen LLC. Total Amount: $282.51. Card #: ************5763. Reference #AD202511261503166312",
      getDate: () => new Date("2025-11-26T12:00:00Z"),
    };
    const paidRes = context.extractReceiptMetadata(paidMsg);
    expect(paidRes.disqualified).toBe(false);
    expect(paidRes.merchant).toBe("Ogles Oxygen LLC (AdaptHealth)");
    expect(paidRes.category).toBe("Healthcare / Medical");
    expect(paidRes.amount).toBe(282.51);
    expect(paidRes.orderId).toBe("Ref #AD202511261503166312");
    expect(paidRes.paymentMethod).toBe("Card ending in 5763");
  });

  test("archiveReceiptInDrive and buildReceiptRow produce canonical names and full rows from extracted GitHub and AllPaid metadata", () => {
    const createdNames: string[] = [];
    const movedIds: string[] = [];
    const stampedIds: string[] = [];
    const { context } = loadGasContext("receipts-ingestion", {
      DriveApp: {
        getFolderById: () => ({
          createFile: (blob: any) => {
            createdNames.push(blob._name);
            return {
              getId: () => "id_pdf",
              getName: () => blob._name,
              setDescription: () => stampedIds.push("id_pdf"),
            };
          },
        }),
        getFileById: () => ({
          getId: () => "id_doc",
          setDescription: () => stampedIds.push("id_doc"),
          moveTo: () => movedIds.push("id_doc"),
        }),
      },
      DocumentApp: {
        ParagraphHeading: { HEADING2: "HEADING2" },
        create: (title: string) => {
          createdNames.push(title);
          return {
            getId: () => "id_doc",
            getBody: () => ({
              appendParagraph: () => ({ setHeading: () => {}, setBold: () => {} }),
              appendHorizontalRule: () => {},
            }),
            saveAndClose: () => {},
          };
        },
      },
    });

    const ghMsg = {
      getFrom: () => "GitHub <noreply@github.com>",
      getSubject: () => "Your GitHub receipt",
      getPlainBody: () =>
        "GitHub, Inc.\nTotal: $18.54 USD\nVisa 4*** **** **** 9224\nTransaction ID: ch_3UriYyJFr6CCHwIi0U5i8kUi",
      getDate: () => new Date("2026-12-28T18:22:36Z"),
      getAttachments: () => [{ getContentType: () => "application/pdf", getName: () => "gh.pdf", copyBlob: () => ({ setName: (n: string) => ({ _name: n }) }) }],
      getThread: () => ({ getId: () => "t_gh" }),
    };
    const ghData = context.extractReceiptMetadata(ghMsg);
    context.archiveReceiptInDrive(ghMsg, ghData, "1tAcCCcSOrv4Yprrm6IrjWKB00fJc9-wX");
    expect(createdNames[0]).toBe("GitHub_Inc__Receipt_2026-10-30_ch3UriYyJFr6CCHwIi0U5i8kUi.pdf");
    const ghRow = context.buildReceiptRow("194nQzKDYo0Bt8tfO1P1UBAD-dtDgSb7CWDatv61-ADI", createdNames[0]!, ghData);
    expect(ghRow).toEqual([
      "GitHub_Inc__Receipt_2026-10-30_ch3UriYyJFr6CCHwIi0U5i8kUi.pdf",
      "GitHub, Inc.",
      "2026-10-30",
      18.54,
      "Card ending in 9224",
      "Professional / Developer Tools & Subscriptions",
      "ch_3UriYyJFr6CCHwIi0U5i8kUi",
      "Your GitHub receipt",
    ]);

    const apMsg = {
      getFrom: () => "AllPaid <no-reply@allpaid.com>",
      getSubject: () => "MARRIAGE LICENSE Payment Confirmation",
      getPlainBody: () =>
        "GREENVILLE COUNTY PROBATE COURT\nTRANSACTION REFERENCE #: 53122790\nCARD #: xxxx-xxxx-xxxx-5763\nPAYMENT INFORMATION\nAPPROVAL #:\nPAYMENT AMOUNT:\nSERVICE FEE:\nTOTAL AMOUNT:\n\n02431D\n$50.00\n$2.50\n$52.50\nATTENTION CARDHOLDER:\nRefunds up to $999.00",
      getDate: () => new Date("2026-12-30T09:04:14Z"),
      getAttachments: () => [],
      getThread: () => ({ getId: () => "t_ap" }),
    };
    const apData = context.extractReceiptMetadata(apMsg);
    context.archiveReceiptInDrive(apMsg, apData, "1tAcCCcSOrv4Yprrm6IrjWKB00fJc9-wX");
    expect(createdNames[1]).toBe("AllPaid_Greenville_County_Probate_Court_Receipt_2026-10-30_Ref53122790");
    const apRow = context.buildReceiptRow("194nQzKDYo0Bt8tfO1P1UBAD-dtDgSb7CWDatv61-ADI", createdNames[1]!, apData);
    expect(apRow).toEqual([
      "AllPaid_Greenville_County_Probate_Court_Receipt_2026-10-30_Ref53122790",
      "AllPaid / Greenville County Probate Court",
      "2026-10-30",
      52.5,
      "Card ending in 5763",
      "Taxes & Government Fees / Marriage License",
      "Ref #53122790",
      "MARRIAGE LICENSE Payment Confirmation",
    ]);
    expect(movedIds).toEqual(["id_doc"]);
    expect(stampedIds).toEqual(["id_pdf", "id_doc"]);
  });

  test("extractReceiptMetadata accepts 1-decimal and whole-dollar totals without matching Subtotal as TOTAL", () => {
    const { context } = loadGasContext("receipts-ingestion");
    const parse = (body: string, subject = "Your receipt") =>
      context.extractReceiptMetadata({
        getFrom: () => "Example Shop <receipts@example.com>",
        getSubject: () => subject,
        getPlainBody: () => body,
        getDate: () => new Date("2026-12-15T12:00:00Z"),
      }).amount;

    // 1-decimal amounts on a label, a bare $ amount, and the subject line
    expect(parse("Order #A1\nTotal Paid: 330.2 USD")).toBe(330.2);
    expect(parse("Thanks for your order\nCharged $330.2 USD")).toBe(330.2);
    expect(parse("Thanks for your order", "Receipt for $12.5")).toBe(12.5);

    // Whole-dollar amounts on explicit total labels, with and without thousands separators
    expect(parse("Order #A2\nTOTAL: $50")).toBe(50);
    expect(parse("Order Total: 1,250 USD\nThanks!")).toBe(1250);
    expect(parse("Amount Paid: $75.")).toBe(75);

    // Two-decimal amounts with thousands separators still parse as before
    expect(parse("Grand Total: $1,234.56")).toBe(1234.56);

    // Subtotal must not be read as TOTAL (\b boundary), for decimal and whole-dollar amounts
    expect(parse("Subtotal: $40.5\nTax: $2.4\nTOTAL: $42.9")).toBe(42.9);
    expect(parse("Subtotal: $40\nTOTAL: $50")).toBe(50);
    expect(parse("Subtotal: $40")).toBe(0);

    // Whole-dollar fallback does not read item counts or dates as amounts
    expect(parse("Total: 3 items\nCharged $45.99")).toBe(45.99);
    expect(parse("Amount Paid 2026-12-14\nCharged $19.99")).toBe(19.99);
  });

  test("archiveReceiptInDrive stamps Schema v1 metadata on both PDF attachments and native Google Docs (INC-002)", () => {
    const descriptions: Record<string, string> = {};
    const makeMockFile = (id: string, name: string) => ({
      getId: () => id,
      getName: () => name,
      getDescription: () => descriptions[id] || "",
      setDescription: (d: string) => {
        descriptions[id] = d;
      },
      moveTo: (_folder: any) => {},
    });

    const pdfFile = makeMockFile("pdf_file_1", "PlayStation_Store_Receipt.pdf");
    const docFile = makeMockFile("doc_file_1", "PlayStation_Store_Receipt_2026-12-10");

    const { context } = loadGasContext("receipts-ingestion", {
      DriveApp: {
        getFolderById: () => ({
          createFile: (_blob: any) => pdfFile,
        }),
        getFileById: () => docFile,
      },
      DocumentApp: {
        ParagraphHeading: { HEADING2: "HEADING2" },
        create: () => ({
          getId: () => "doc_file_1",
          getBody: () => ({
            appendParagraph: () => ({
              setHeading: () => {},
              setBold: () => {},
            }),
            appendHorizontalRule: () => {},
          }),
          saveAndClose: () => {},
        }),
      },
    });

    const sampleData = {
      merchant: "PlayStation Store",
      date: "2026-12-10",
      amount: 5.99,
      paymentMethod: "Card ending in 5763",
      category: "Entertainment / Gaming & Subscriptions",
      orderId: "Order #787098100027464",
      description: "Thank You For Your Purchase",
    };

    // Case A: PDF Attachment
    const pdfMsg = {
      getAttachments: () => [
        {
          getContentType: () => "application/pdf",
          getName: () => "receipt.pdf",
          copyBlob: () => ({ setName: () => ({}) }),
        },
      ],
      getThread: () => ({ getId: () => "thread_1" }),
      getPlainBody: () => "Order Number: 787098100027464",
    };
    context.archiveReceiptInDrive(pdfMsg, sampleData, "1tAcCCcSOrv4Yprrm6IrjWKB00fJc9-wX");
    const pdfMeta = JSON.parse(descriptions["pdf_file_1"] || "{}");
    expect(pdfMeta.schema_v).toBe(1);
    expect(pdfMeta.doc_type).toBe("Tax / Financial Record");
    expect(pdfMeta.tags).toEqual(["Tax / Financial Record"]);
    expect(pdfMeta.confidence).toBe(1.0);
    expect(pdfMeta.tagged_by).toBe("receipts_ingestion");

    // Case B: Native Google Doc
    const docMsg = {
      getAttachments: () => [],
      getThread: () => ({ getId: () => "thread_2" }),
      getPlainBody: () => "Order Number: 787098100027464",
    };
    context.archiveReceiptInDrive(docMsg, sampleData, "1tAcCCcSOrv4Yprrm6IrjWKB00fJc9-wX");
    const docMeta = JSON.parse(descriptions["doc_file_1"] || "{}");
    expect(docMeta.schema_v).toBe(1);
    expect(docMeta.doc_type).toBe("Tax / Financial Record");
    expect(docMeta.tags).toEqual(["Tax / Financial Record"]);
    expect(docMeta.confidence).toBe(1.0);
    expect(docMeta.tagged_by).toBe("receipts_ingestion");
  });

  test("extractReceiptMetadata handles PayPal P2P vs merchant, Amazon digital vs physical, and missing order IDs", () => {
    const { context } = loadGasContext("receipts-ingestion");

    // 1. PayPal P2P transfer -> disqualified
    const p2pMsg = {
      getFrom: () => "service@paypal.com",
      getSubject: () => "You sent a payment of $50.00 USD",
      getPlainBody: () => "You sent $50.00 to Jane Doe for dinner.",
      getDate: () => new Date("2026-12-01T12:00:00Z"),
    };
    expect(context.extractReceiptMetadata(p2pMsg).disqualified).toBe(true);

    // 2. PayPal Spotify USA -> qualified subscription
    const spotifyMsg = {
      getFrom: () => "service@paypal.com",
      getSubject: () => "Receipt for your payment to Spotify USA Inc",
      getPlainBody: () => "Merchant\nSpotify USA Inc\nInvoice ID: SP-2026-12\nTotal Paid: $11.99",
      getDate: () => new Date("2026-12-02T12:00:00Z"),
    };
    const spotRes = context.extractReceiptMetadata(spotifyMsg);
    expect(spotRes.disqualified).toBe(false);
    expect(spotRes.merchant).toBe("Spotify USA Inc");
    expect(spotRes.category).toBe("Entertainment / Subscriptions");
    expect(spotRes.orderId).toBe("Order ID: SP-2026-12");

    // 3. Amazon Kindle digital vs physical
    const kindleMsg = {
      getFrom: () => "digital-no-reply@amazon.com",
      getSubject: () => "Amazon.com order of Clean Architecture",
      getPlainBody: () => "Order # D01-1234567-7654321\nOrder Total: $19.99",
      getDate: () => new Date("2026-12-03T12:00:00Z"),
    };
    const kindleRes = context.extractReceiptMetadata(kindleMsg);
    expect(kindleRes.merchant).toBe("Amazon.com");
    expect(kindleRes.category).toBe("Entertainment / Books & Digital Media");
    expect(kindleRes.orderId).toBe("Order #D01-1234567-7654321");

    // 4. PlayStation without Order ID gracefully yields empty orderId
    const noIdPs = context.extractReceiptMetadata({
      getFrom: () => "reply@txn-email.playstation.com",
      getSubject: () => "Purchase Receipt",
      getPlainBody: () => "Total: $9.99",
      getDate: () => new Date("2026-12-04T12:00:00Z"),
    });
    expect(noIdPs.merchant).toBe("PlayStation Store");
    expect(noIdPs.orderId).toBe("");
    expect(noIdPs.amount).toBe(9.99);
  });

  test("archiveReceiptInDrive sanitizes filenames and falls back to file.setDescription when SparkCore is absent", () => {
    let createdPdfName = "";
    let createdDocTitle = "";
    const rawDescriptions: Record<string, string> = {};

    const pdfFile = {
      getId: () => "pdf_fallback",
      getName: () => createdPdfName,
      setDescription: (d: string) => {
        rawDescriptions["pdf_fallback"] = d;
      },
    };
    const docFile = {
      getId: () => "doc_fallback",
      getName: () => createdDocTitle,
      setDescription: (d: string) => {
        rawDescriptions["doc_fallback"] = d;
      },
      moveTo: () => {},
    };

    const { context } = loadGasContext("receipts-ingestion", {
      DriveApp: {
        getFolderById: () => ({
          createFile: (blob: any) => {
            createdPdfName = blob._name;
            return pdfFile;
          },
        }),
        getFileById: () => docFile,
      },
      DocumentApp: {
        ParagraphHeading: { HEADING2: "HEADING2" },
        create: (title: string) => {
          createdDocTitle = title;
          return {
            getId: () => "doc_fallback",
            getBody: () => ({
              appendParagraph: () => ({ setHeading: () => {}, setBold: () => {} }),
              appendHorizontalRule: () => {},
            }),
            saveAndClose: () => {},
          };
        },
      },
    });
    context.SparkCore = undefined;

    const sampleData = {
      merchant: "Papa John's",
      date: "2026-12-11",
      amount: 28.45,
      paymentMethod: "Card on file",
      category: "Dining / Meals",
      orderId: "Order #9823412",
      description: "Online food & dining order",
    };

    context.archiveReceiptInDrive(
      {
        getAttachments: () => [
          {
            getContentType: () => "application/pdf",
            getName: () => "receipt.pdf",
            copyBlob: () => ({ setName: (n: string) => ({ _name: n }) }),
          },
        ],
        getThread: () => ({ getId: () => "t_pdf" }),
        getPlainBody: () => "",
      },
      sampleData,
      "1tAcCCcSOrv4Yprrm6IrjWKB00fJc9-wX"
    );
    expect(createdPdfName).toBe("Papa_John_s_Receipt_2026-12-11_Order9823412.pdf");
    expect(JSON.parse(rawDescriptions["pdf_fallback"] || "{}").schema_v).toBe(1);

    context.archiveReceiptInDrive(
      {
        getAttachments: () => [],
        getThread: () => ({ getId: () => "t_doc" }),
        getPlainBody: () => "Receipt body",
      },
      sampleData,
      "1tAcCCcSOrv4Yprrm6IrjWKB00fJc9-wX"
    );
    expect(createdDocTitle).toBe("Papa_John_s_Receipt_2026-12-11_Order9823412");
    expect(JSON.parse(rawDescriptions["doc_fallback"] || "{}").tagged_by).toBe("receipts_ingestion");
  });

  test("appendRowToSheet sanitizes formula-injection payloads via SparkCore", () => {
    const appended: any[][] = [];
    const { context } = loadGasContext("receipts-ingestion", {
      SpreadsheetApp: {
        openById: () => ({
          getSheetByName: () => ({
            getLastRow: () => 0,
            getMaxRows: () => 100,
            getMaxColumns: () => 20,
            getRange: () => ({
              setNumberFormat: () => {},
              setValues: (rows: any[][]) => { appended.push(...rows); },
            }),
            appendRow: (row: any[]) => appended.push(row),
          }),
          getSheets: () => [],
        }),
      },
    });

    context.appendRowToSheet("194nQzKDYo0Bt8tfO1P1UBAD-dtDgSb7CWDatv61-ADI", "=HYPERLINK(\"http://evil\")", {
      year: 2026,
      merchant: "+EvilCorp",
      date: "2026-12-10",
      amount: 10.0,
      paymentMethod: "@Card",
      category: "Merchandise / General",
      orderId: "-1234",
      description: "=SUM(A1:A2)",
    });

    expect(appended.length).toBe(1);
    expect(appended[0]![0]).toBe("'=HYPERLINK(\"http://evil\")");
    expect(appended[0]![1]).toBe("'+EvilCorp");
    expect(appended[0]![4]).toBe("'@Card");
    expect(appended[0]![6]).toBe("'-1234");
    expect(appended[0]![7]).toBe("'=SUM(A1:A2)");
  });

  test("runDailyReceiptIngestion deduplicates messages, skips existing orders, routes review_needed, and honors budget", () => {
    const createdFiles: string[] = [];
    const appendedRows: Record<string, any[][]> = {};
    const createdLabels: string[] = [];

    const labelsMap: Record<string, { name: string }> = {
      "financial receipts": { name: "financial receipts" },
      "receipts/indexed": { name: "receipts/indexed" },
    };

    const makeThread = (id: string, messages: any[]) => {
      const added: string[] = [];
      const removed: string[] = [];
      return {
        id,
        added,
        removed,
        getMessages: () => messages,
        addLabel: (l: any) => added.push(l.name),
        removeLabel: (l: any) => removed.push(l.name),
      };
    };

    const t1MsgNoPdf = {
      isInTrash: () => false,
      isDraft: () => false,
      getFrom: () => "reply@txn-email.playstation.com",
      getSubject: () => "Thank You For Your Purchase",
      getPlainBody: () => "Order Number: 787098100027464\nTotal: $5.99",
      getDate: () => new Date("2026-12-10T12:00:00Z"),
      getAttachments: () => [],
      getThread: () => ({ getId: () => "t1" }),
    };
    const t1MsgWithPdf = {
      ...t1MsgNoPdf,
      getAttachments: () => [
        {
          getContentType: () => "application/pdf",
          getName: () => "ps_receipt.pdf",
          copyBlob: () => ({ setName: (n: string) => ({ _name: n }) }),
        },
      ],
    };
    const thread1 = makeThread("t1", [t1MsgNoPdf, t1MsgWithPdf]);

    const thread2 = makeThread("t2", [
      {
        isInTrash: () => false,
        isDraft: () => false,
        getFrom: () => "donotreply@audible.com",
        getSubject: () => "Audible Receipt",
        getPlainBody: () => "Order Number: EXISTING-999\nTotal Paid: $14.95",
        getDate: () => new Date("2026-12-11T12:00:00Z"),
        getAttachments: () => [],
        getThread: () => ({ getId: () => "t2" }),
      },
    ]);

    const thread3 = makeThread("t3", [
      {
        isInTrash: () => false,
        isDraft: () => false,
        getFrom: () => "homedepot@order.homedepot.com",
        getSubject: () => "Pickup complete survey",
        getPlainBody: () => "Rate your visit",
        getDate: () => new Date("2026-12-12T12:00:00Z"),
        getAttachments: () => [],
        getThread: () => ({ getId: () => "t3" }),
      },
    ]);

    const thread4 = makeThread("t4", [
      {
        isInTrash: () => false,
        isDraft: () => false,
        getFrom: () => "service@email.papajohns.com",
        getSubject: () => "Papa John's Order",
        getPlainBody: () => "Order #555\nTotal Paid: $20.00",
        getDate: () => new Date("2026-12-13T12:00:00Z"),
        getAttachments: () => [],
        getThread: () => ({ getId: () => "t4" }),
      },
    ]);

    let budgetChecks = 0;
    const { context, logs } = loadGasContext("receipts-ingestion", {
      GmailApp: {
        getUserLabelByName: (name: string) => labelsMap[name] || null,
        createLabel: (name: string) => {
          createdLabels.push(name);
          labelsMap[name] = { name };
          return labelsMap[name];
        },
        search: () => [thread1, thread2, thread3, thread4],
        getMessagesForThreads: (ts: any[]) => ts.map((t: any) => t.getMessages()),
      },
      SpreadsheetApp: {
        openById: (id: string) => ({
          getSheetByName: () => ({
            getLastRow: () => (id === "194nQzKDYo0Bt8tfO1P1UBAD-dtDgSb7CWDatv61-ADI" ? 2 : 1),
            getMaxRows: () => 100,
            getMaxColumns: () => 20,
            getRange: () => ({
              getValues: () => [["Existing_Audible.pdf", "Audible", "2026-12-11", 14.95, "Card", "Cat", "Order #EXISTING-999"]],
              setNumberFormat: () => {},
              setValues: (rows: any[][]) => {
                appendedRows[id] = (appendedRows[id] || []).concat(rows);
              },
            }),
            appendRow: (row: any[]) => {
              appendedRows[id] = appendedRows[id] || [];
              appendedRows[id].push(row);
            },
          }),
          getSheets: () => [],
        }),
      },
      DriveApp: {
        getFolderById: () => ({
          createFile: (blob: any) => {
            createdFiles.push(blob._name);
            return {
              getId: () => "created_" + createdFiles.length,
              getName: () => blob._name,
              getDescription: () => "",
              setDescription: () => {},
            };
          },
        }),
      },
    });

    context.SparkCore.createExecutionBudget = () => ({
      isTimeExpiring: () => ++budgetChecks > 3,
    });

    context.runDailyReceiptIngestion();

    expect(createdLabels).toEqual(["receipts/review_needed"]);
    expect(createdFiles).toEqual(["PlayStation_Store_Receipt_2026-10-30_Order787098100027464.pdf"]);
    expect(appendedRows["194nQzKDYo0Bt8tfO1P1UBAD-dtDgSb7CWDatv61-ADI"]?.length).toBe(1);
    expect(thread1.added).toContain("receipts/indexed");
    expect(thread1.removed).toContain("receipts/review_needed");
    expect(thread2.added).toContain("receipts/indexed");
    expect(thread3.added).toContain("receipts/review_needed");
    expect(thread4.added).toEqual([]);
    expect(logs.some((l: string) => l.includes("[BUDGET_EXPIRED]"))).toBe(true);
  });

  test("runDailyReceiptIngestion routes Unknown Merchant messages to receipts/review_needed without archiving", () => {
    const createdFiles: string[] = [];
    const appendedRows: any[][] = [];
    const labelsMap: Record<string, { name: string }> = {
      "financial receipts": { name: "financial receipts" },
      "receipts/indexed": { name: "receipts/indexed" },
      "receipts/review_needed": { name: "receipts/review_needed" },
    };
    const added: string[] = [];
    const removed: string[] = [];
    const unknownThread = {
      getMessages: () => [
        {
          isInTrash: () => false,
          isDraft: () => false,
          getFrom: () => "Mystery Vendor <billing@unknown-vendor.example>",
          getSubject: () => "Payment confirmation",
          getPlainBody: () => "Total Paid: $99.00",
          getDate: () => new Date("2026-12-20T12:00:00Z"),
          getAttachments: () => [],
          getThread: () => ({ getId: () => "t_unknown" }),
        },
      ],
      addLabel: (l: any) => added.push(l.name),
      removeLabel: (l: any) => removed.push(l.name),
    };

    const { context, logs } = loadGasContext("receipts-ingestion", {
      GmailApp: {
        getUserLabelByName: (name: string) => labelsMap[name] || null,
        createLabel: (name: string) => {
          labelsMap[name] = { name };
          return labelsMap[name];
        },
        search: () => [unknownThread],
        getMessagesForThreads: (ts: any[]) => ts.map((t: any) => t.getMessages()),
      },
      SpreadsheetApp: {
        openById: () => ({
          getSheetByName: () => ({
            getLastRow: () => 1,
            getMaxRows: () => 100,
            getMaxColumns: () => 20,
            getRange: () => ({ getValues: () => [], setNumberFormat: () => {}, setValues: (rows: any[][]) => appendedRows.push(...rows) }),
            appendRow: (row: any[]) => appendedRows.push(row),
          }),
          getSheets: () => [],
        }),
      },
      DriveApp: {
        getFolderById: () => ({
          createFile: (blob: any) => {
            createdFiles.push(blob._name);
            return { getId: () => "id_u", getName: () => blob._name, setDescription: () => {} };
          },
        }),
      },
    });

    context.runDailyReceiptIngestion();

    expect(createdFiles).toEqual([]);
    expect(appendedRows).toEqual([]);
    expect(added).toEqual(["receipts/review_needed"]);
    expect(removed).toEqual([]);
    expect(logs.some((l: string) => l.includes("Unknown Merchant"))).toBe(true);
  });

  test("setupDailyTrigger delegates to SparkCore.installDailyTrigger for 8:30 AM", () => {
    let installedArgs: any[] = [];
    const { context } = loadGasContext("receipts-ingestion");
    context.SparkCore.installDailyTrigger = (fn: string, hour: number, minute: number) => {
      installedArgs = [fn, hour, minute];
    };

    context.setupDailyTrigger();
    expect(installedArgs).toEqual(["runDailyReceiptIngestion", 8, 30]);
  });

  test("appendRowsToSheet batches multiple buildReceiptRow entries into a single SheetKit.batchAppendRows call", () => {
    const batchCalls: { sheetName: string; rows: any[][] }[] = [];
    const targetSheet = { name: "Receipts", getLastRow: () => 1 };
    const { context } = loadGasContext("receipts-ingestion", {
      SpreadsheetApp: {
        openById: () => ({
          getSheetByName: () => targetSheet,
          getSheets: () => [targetSheet],
        }),
      },
    });
    context.SparkCore.SheetKit.batchAppendRows = (sheet: any, rows: any[][]) => {
      batchCalls.push({ sheetName: sheet.name, rows });
    };

    const row1 = context.buildReceiptRow("SHEET_2026_ID", "2026-01-10_Acme.pdf", {
      merchant: "Acme",
      date: "2026-01-10",
      amount: 12.5,
      currency: "USD",
      category: "Office",
      orderId: "ORD-1",
      summary: "Paper",
    });
    const row2 = context.buildReceiptRow("SHEET_2026_ID", "2026-01-11_Globex.pdf", {
      merchant: "Globex",
      date: "2026-01-11",
      amount: 40.0,
      currency: "USD",
      category: "Software",
      orderId: "ORD-2",
      summary: "License",
    });

    context.appendRowsToSheet("SHEET_2026_ID", [row1, row2]);
    expect(batchCalls.length).toBe(1);
    expect(batchCalls[0]!.sheetName).toBe("Receipts");
    expect(batchCalls[0]!.rows.length).toBe(2);
  });
});

describe("2. Writing Style & Tone Reference Index (Code.js)", () => {
  test("getIndexedFileIds extracts 25+ char Drive File IDs from full URLs", () => {
    const mockSheets: Record<string, any[][]> = {
      "Master Index": [
        ["Header"],
        ["https://docs.google.com/document/d/1ff-NNFmnDyMihct__f4bEkzNjfjPaOaK2gq65Jtn_hU/edit"],
      ],
      "Review_Queue": [
        ["Header"],
        ["1jhhFetAkdzPuk1aUaMrnonMlMc5NwciOXoX60Uo2j8g"],
      ],
      "Rejected Files": [
        ["Header"],
        ["https://drive.google.com/file/d/1mNEugS6WJ5i1x7sYgbAW3OGjWpiHOZetoo7r6Pl6-qo/view"],
      ],
    };

    const { context } = loadGasContext("writing-style-index");
    const ss = {
      getSheetByName: (name: string) => {
        const rows = mockSheets[name] || [];
        return {
          getLastRow: () => rows.length,
          getRange: () => ({
            getValues: () => rows.slice(1),
          }),
        };
      },
    };

    const ids: Set<string> = context.getIndexedFileIds(ss);
    expect(ids.has("1ff-NNFmnDyMihct__f4bEkzNjfjPaOaK2gq65Jtn_hU")).toBe(true);
    expect(ids.has("1jhhFetAkdzPuk1aUaMrnonMlMc5NwciOXoX60Uo2j8g")).toBe(true);
    expect(ids.has("1mNEugS6WJ5i1x7sYgbAW3OGjWpiHOZetoo7r6Pl6-qo")).toBe(true);
  });

  test("autoDiscoverExclusion only excludes a folder when that specific folder has >= 3 rejections", () => {
    let excludedValue = "";
    const { context } = loadGasContext("writing-style-index", {
      DriveApp: {
        getRootFolder: () => ({ getId: () => "ROOT_FOLDER_ID" }),
      },
    });

    const ss = {
      getSheetByName: (name: string) => {
        if (name === "Rejected Files") {
          return {
            getLastRow: () => 4,
            getRange: () => ({
              getValues: () => [
                ["Excluded [FolderID:OTHER_FOLDER]"],
                ["Excluded [FolderID:OTHER_FOLDER]"],
                ["Excluded [FolderID:TARGET_FOLDER]"],
              ],
            }),
          };
        }
        if (name === "System_Config") {
          return {
            getDataRange: () => ({
              getValues: () => [
                ["Setting Key", "Value"],
                ["EXCLUDED_FOLDER_IDS", ""],
              ],
            }),
            getRange: () => ({
              setValue: (v: string) => {
                excludedValue = v;
              },
            }),
          };
        }
        return null;
      },
    };

    // Only 2 total for TARGET_FOLDER (1 in sheet + 1 pending) -> should NOT exclude
    context.autoDiscoverExclusion(ss, "TARGET_FOLDER", [
      ["", "", "", "", "", "", "", "", "", "", "Excluded [FolderID:TARGET_FOLDER]"],
    ]);
    expect(excludedValue).toBe("");

    // Now 3 total for TARGET_FOLDER (1 in sheet + 2 pending) -> SHOULD exclude
    context.autoDiscoverExclusion(ss, "TARGET_FOLDER", [
      ["", "", "", "", "", "", "", "", "", "", "Excluded [FolderID:TARGET_FOLDER]"],
      ["", "", "", "", "", "", "", "", "", "", "Excluded [FolderID:TARGET_FOLDER]"],
    ]);
    expect(excludedValue).toBe("TARGET_FOLDER");
  });

  test("normalizeYearOrDateCell cleans float years and Excel serial dates, and applyApprovedTaxonomyMerges consolidates synonyms", () => {
    const { context } = loadGasContext("writing-style-index", {
      Utilities: {
        formatDate: (d: Date, _tz: string, fmt: string) =>
          fmt === "yyyy-MM-dd" ? d.toISOString().slice(0, 10) : d.toISOString().slice(0, 4),
      },
    });

    expect(context.normalizeYearOrDateCell("2025.0", false)).toBe("2025");
    expect(context.normalizeYearOrDateCell("46241.0", false)).toBe("2026");
    expect(context.normalizeYearOrDateCell("46237.0", true)).toBe("2026-08-03");

    let masterAudienceVals = [["TTRPG Players"], ["TTRPG Campaign Players"]];
    let deletedTaxRow = 0;
    let proposalStatus = "";
    let proposalGetRangeListCalls = 0;
    let proposalBatchedA1s: string[] = [];

    const mockSS = {
      getSheetByName: (name: string) => {
        if (name === "Taxonomy_Proposals") {
          return {
            getLastRow: () => 2,
            getDataRange: () => ({
              getValues: () => [
                ["Category", "Proposed Consolidated Term", "Terms to Merge", "Status"],
                ["Audiences", "TTRPG Players & Game Masters", "TTRPG Players, TTRPG Campaign Players", "APPROVED"],
              ],
            }),
            getRangeList: (a1s: string[]) => ({
              setValue: (v: string) => {
                proposalGetRangeListCalls++;
                proposalBatchedA1s = a1s;
                if (a1s.length > 0) proposalStatus = v;
              },
            }),
            getRange: () => ({
              setValue: (v: string) => {
                proposalStatus = v;
              },
            }),
          };
        }
        if (name === "Master Index") {
          return {
            getLastRow: () => 4,
            getRange: () => ({
              getValues: () => masterAudienceVals,
              setValues: (v: string[][]) => {
                masterAudienceVals = v;
              },
            }),
          };
        }
        if (name === "Audiences") {
          return {
            getLastRow: () => 3,
            getDataRange: () => ({
              getValues: () => [
                ["Term", "Description", "Example"],
                ["TTRPG Players & Game Masters", "Canonical term", "Ex"],
                ["TTRPG Players", "Synonym", "Ex"],
              ],
            }),
            deleteRow: (r: number) => {
              deletedTaxRow = r;
            },
          };
        }
        return null;
      },
    };

    context.applyApprovedTaxonomyMerges(mockSS);
    expect(masterAudienceVals).toEqual([
      ["TTRPG Players & Game Masters"],
      ["TTRPG Players & Game Masters"],
    ]);
    expect(deletedTaxRow).toBe(3);
    expect(proposalStatus).toBe("CONSOLIDATED");
    expect(proposalGetRangeListCalls).toBe(1);
    expect(proposalBatchedA1s).toEqual(["D2"]);
  });

  test("classifySampleWithGemini cascades through dynamic model ladder on HTTP 429 quota exhaustion", () => {
    const attemptedUrls: string[] = [];
    const { context, logs } = loadGasContext("writing-style-index", {
      PropertiesService: createPropertiesServiceMock({
        GEMINI_API_KEY: "fake_key_style",
        GEMINI_MODEL_LADDER: "gemini-2.5-flash,gemini-2.5-flash-lite",
      }),
      UrlFetchApp: createUrlFetchAppMock((url) => {
        attemptedUrls.push(url);
        if (url.includes("gemini-2.5-flash:")) {
          return createHttpResponse(429, { error: { code: 429, message: "RESOURCE_EXHAUSTED" } });
        }
        if (url.includes("gemini-2.5-flash-lite:")) {
          return createGeminiCandidateResponse({
            isAiGenerated: false,
            rejectionReason: "",
            hasAmbiguity: false,
            audience: "TTRPG Game Masters",
            topic: "Campaign Architecture",
            style: "Analytical & Structured",
            tone: "Encouraging & Direct",
            exemplaryQuote: "Every encounter must test a choice, not just resource attrition.",
            strategicNotes: "Exemplifies DM guidance principles.",
            confidenceScore: 0.96,
          });
        }
        return createHttpResponse(500, "error");
      }),
      Utilities: createUtilitiesMock(),
    });

    const config = {
      MODEL_LADDER: ["gemini-2.5-flash", "gemini-2.5-flash-lite"],
    };
    const result = context.classifySampleWithGemini("Sample prose text about campaign design.", "Session 10 Notes", config);
    expect(result).not.toBeNull();
    expect(result.audience).toBe("TTRPG Game Masters");
    expect(result._modelUsed).toBe("gemini-2.5-flash-lite");
    expect(logs.some((l: string) => l.includes('[MODEL_LADDER_ROTATE] Model "gemini-2.5-flash" quota exhausted (HTTP 429)'))).toBe(true);
    expect(logs.some((l: string) => l.includes('[SUCCESS] Style classification succeeded using model: "gemini-2.5-flash-lite"'))).toBe(true);
  });

  test("classifySampleWithGemini systemInstruction and schema screen AI-drafted legal/regulatory tables, third-person Wryen references, and borderline ambiguity", () => {
    let capturedPayload: any = null;
    const { context } = loadGasContext("writing-style-index", {
      PropertiesService: createPropertiesServiceMock({ GEMINI_API_KEY: "fake_key_style" }),
      UrlFetchApp: createUrlFetchAppMock((_url, opts) => {
        capturedPayload = JSON.parse(opts?.payload);
        return createGeminiCandidateResponse({
          isAiGenerated: true,
          rejectionReason: "AI-drafted legal cover sheet referring to Mr. Meek in third person.",
          hasAmbiguity: false,
          audience: "Legal / Regulatory",
          topic: "Filing Cover Sheet",
          style: "Structured Table",
          tone: "Formal",
          exemplaryQuote: "",
          strategicNotes: "",
          confidenceScore: 0.1,
        });
      }),
      Utilities: createUtilitiesMock(),
    });

    context.classifySampleWithGemini(
      "Witness Statement Cover Sheet for Geoffrey Wryen Meek (Mr. Meek).",
      "Witness Statement Cover Sheet — Statutory Cross-Reference",
      { MODEL_LADDER: ["gemini-2.5-flash"] }
    );

    expect(capturedPayload).not.toBeNull();
    const sysText: string = capturedPayload.systemInstruction?.parts?.[0]?.text || "";
    const schemaProps = capturedPayload.generationConfig?.responseSchema?.properties || {};

    expect(sysText).toMatch(/legal|regulatory/i);
    expect(sysText).toMatch(/cross-reference|cover sheet/i);
    expect(sysText).toMatch(/strategy|remediation/i);
    expect(sysText).toMatch(/third[- ]person/i);
    expect(sysText).toContain("Mr. Meek");
    expect(sysText).toContain("Geoffrey Wryen Meek");
    expect(sysText).toMatch(/hasAmbiguity/i);
    expect(sysText).toMatch(/0\.85/);
    expect(schemaProps.isAiGenerated?.description || "").toMatch(/legal|regulatory|cover sheet|third[- ]person/i);
    expect(schemaProps.hasAmbiguity?.description || "").toMatch(/uncertain|AI[- ]assisted|Review_Queue/i);
  });

  test("hasAiProvenanceMarker detects embedded Gemini provenance markers zero-token", () => {
    const { context } = loadGasContext("writing-style-index");

    expect(context.hasAiProvenanceMarker("Some doc body\n\nGenerated by Gemini | spark-provenance: ai_generated")).toBe(true);
    expect(context.hasAiProvenanceMarker("<!-- spark-provenance: ai_generated -->\n# Spec")).toBe(true);
    expect(context.hasAiProvenanceMarker('{"schema_v": 1, "author_type": "ai_generated"}')).toBe(true);
    expect(context.hasAiProvenanceMarker("Just normal human-written prose about campaign design.")).toBe(false);
    expect(context.hasAiProvenanceMarker("")).toBe(false);
  });

  test("scanAndIndexWritingSamples logs tagAsAiGenerated failures and keeps screening (non-fatal)", () => {
    const makeFile = (id: string) => ({
      getId: () => id,
      getName: () => id + ".md",
      getUrl: () => "https://drive.example/" + id,
      getOwner: () => ({ getEmail: () => "owner@example.com" }),
    });
    const files = [makeFile("prov_file"), makeFile("classified_file")];
    let idx = 0;
    const { context, logs } = loadGasContext("writing-style-index", {
      SpreadsheetApp: { openById: () => ({ getSheetByName: () => ({}) }) },
      DriveApp: {
        searchFiles: () => ({
          hasNext: () => idx < files.length,
          next: () => files[idx++],
        }),
      },
    });

    const appended: any[][] = [];
    const scriptErrors: string[] = [];
    const defaultConfig = vm.runInContext("DEFAULT_CONFIG", context);
    // Top-level Code.js functions must be rebound inside the VM context to be stubbed.
    context.__stubs = {
      loadSystemConfig: () => ({
        ...defaultConfig,
        PRIMARY_USER_EMAIL: "owner@example.com",
        BATCH_SIZE: 5,
        MIN_WORD_COUNT: 0,
        SCAN_WINDOW_DAYS: 1,
      }),
      getIndexedFileIds: () => new Set(),
      remediateStyleIndexSheet: () => {},
      autoDiscoverExclusion: () => {},
      getPrimaryParentId: () => "parent",
      isFolderExcluded: () => false,
      isTitleExcluded: () => false,
      isAiTaggedInDescription: () => false,
      extractFileText: (file: any) =>
        file.getId() === "prov_file" ? "spark-provenance: ai_generated" : "Plain prose.",
      classifySampleWithGemini: () => ({ isAiGenerated: true, topic: "Ops", audience: "Self" }),
      tagAsAiGenerated: (fileId: string) => {
        if (fileId === "prov_file") throw new Error("Drive permission denied");
        throw "metadata write failed"; // non-Error throw value
      },
      appendRowsInBatch: (_sheet: any, rows: any[][]) => appended.push(...rows),
      clearBackfillContinuationTriggers: () => {},
      handleScriptError: (_ss: any, _cfg: any, msg: string) => scriptErrors.push(msg),
    };
    vm.runInContext(
      Object.keys(context.__stubs)
        .map((name) => `${name} = __stubs.${name};`)
        .join("\n"),
      context,
    );

    context.scanAndIndexWritingSamples();

    expect(logs).toContain("[WARN] tagAsAiGenerated failed for prov_file: Drive permission denied");
    expect(logs).toContain("[WARN] tagAsAiGenerated failed for classified_file: metadata write failed");
    expect(scriptErrors).toEqual([]);
    expect(appended.map((row) => row[0])).toEqual(["prov_file.md", "classified_file.md"]);
  });

  test("runMonthlyTaxonomyClustering handles model quota failover and stages merge proposals", () => {
    let proposalAppended: any[] = [];
    const mockProposalsSheet = {
      getLastRow: () => 1,
      getMaxRows: () => 100,
      getMaxColumns: () => 10,
      getRange: () => ({
        setNumberFormat: () => {},
        setValues: (rows: any[][]) => { if (rows[0]) proposalAppended = rows[0]; },
      }),
      appendRow: (row: any[]) => { proposalAppended = row; },
    };
    const mockAudiencesSheet = {
      getLastRow: () => 4,
      getRange: () => ({
        getValues: () => [
          ["TTRPG Players"],
          ["TTRPG Campaign Players"],
          ["Game Masters"],
        ],
      }),
    };

    const mockSystemConfigSheet = {
      getDataRange: () => ({
        getValues: () => [
          ["Setting Key", "Value", "Description"],
          ["GEMINI_MODEL_LADDER", "gemini-2.5-flash,gemini-2.5-flash-lite", ""],
        ],
      }),
    };

    const mockSS = {
      getSheetByName: (name: string) => {
        if (name === "Taxonomy_Proposals") return mockProposalsSheet;
        if (name === "Audiences") return mockAudiencesSheet;
        if (name === "System_Config") return mockSystemConfigSheet;
        return null;
      },
      insertSheet: () => ({
        getLastRow: () => 0,
        getMaxRows: () => 100,
        getMaxColumns: () => 20,
        appendRow: () => {},
        getRange: () => ({ setFontWeight: () => {}, setNumberFormat: () => {}, setValues: () => {} }),
        setFrozenRows: () => {},
      }),
    };

    const { context } = loadGasContext("writing-style-index", {
      SpreadsheetApp: {
        openById: () => mockSS,
      },
      PropertiesService: createPropertiesServiceMock({
        GEMINI_API_KEY: "fake_key_style",
        GEMINI_MODEL_LADDER: "gemini-2.5-flash,gemini-2.5-flash-lite",
      }),
      UrlFetchApp: createUrlFetchAppMock((url) => {
        if (url.includes("gemini-2.5-flash:")) {
          return createHttpResponse(429, { error: { code: 429, message: "RESOURCE_EXHAUSTED" } });
        }
        if (url.includes("gemini-2.5-flash-lite:")) {
          return createGeminiCandidateResponse([
            {
              canonicalTerm: "TTRPG Players & Game Masters",
              mergedTerms: ["TTRPG Players", "TTRPG Campaign Players"],
            },
          ]);
        }
        return createHttpResponse(500, "error");
      }),
      Utilities: createUtilitiesMock(),
    });

    context.runMonthlyTaxonomyClustering();
    expect(proposalAppended).toEqual([
      "Audiences",
      "TTRPG Players & Game Masters",
      "TTRPG Players, TTRPG Campaign Players",
      "PENDING_APPROVAL"
    ]);
  });

  test("callGeminiAPI in writing-style-index bans daily-exhausted models until reset", () => {
    const attemptedUrls: string[] = [];

    const urlFetchApp = createUrlFetchAppMock((url) => {
      attemptedUrls.push(url);
      if (url.includes("gemini-2.5-flash:")) {
        return createHttpResponse(429, {
          error: {
            code: 429,
            message: "Quota exceeded for quota metric 'GenerateContent requests per day' (Free tier per day limit reached)",
            status: "RESOURCE_EXHAUSTED",
          },
        });
      }
      if (url.includes("gemini-2.5-flash-lite:")) {
        return createGeminiCandidateResponse({ isAiGenerated: false, audience: "General" });
      }
      return createHttpResponse(500, "error");
    });

    const { context } = loadGasContext("writing-style-index", {
      UrlFetchApp: urlFetchApp,
      CacheService: createCacheServiceMock(),
      PropertiesService: createPropertiesServiceMock(),
      Utilities: createUtilitiesMock(),
    });

    const ladder = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
    const res = context.callGeminiAPI({ test: 1 }, "fake_key", ladder);
    expect(res).not.toBeNull();
    expect(res.audience).toBe("General");
    expect(res._modelUsed).toBe("gemini-2.5-flash-lite");
    expect(context.isModelDailyExhausted("gemini-2.5-flash")).toBe(true);

    const activeLadder = context.getDynamicModelLadder("fake_key", ladder);
    expect(activeLadder).toEqual(["gemini-2.5-flash-lite"]);
  });

  test("handleScriptError delegates to SparkCore.upsertAlertTask and updates existing open QUOTA_EXHAUSTED task instead of duplicating", () => {
    const openTasks: Array<{ id: string; title: string; notes: string; status: string }> = [];
    let inserts = 0;
    let patches = 0;

    const { context } = loadGasContext("writing-style-index", {
      Tasks: {
        newTask: () => ({}),
        Tasks: {
          list: () => ({ items: openTasks }),
          insert: (t: any) => {
            inserts++;
            const created = { id: "t_" + inserts, title: t.title, notes: t.notes, status: "needsAction" };
            openTasks.push(created);
            return created;
          },
          patch: (patchPayload: any, _listId: string, taskId: string) => {
            patches++;
            const found = openTasks.find((t) => t.id === taskId);
            if (found) Object.assign(found, patchPayload);
            return found;
          },
        },
      },
    });

    context.handleScriptError(null, {}, "Gemini API Quota Exhausted (Pipeline Paused)", new Error("429 RPD limit"));
    expect(inserts).toBe(1);
    expect(patches).toBe(0);
    expect(openTasks[0]!.notes).toContain("[Spark-Alert: QUOTA_EXHAUSTED]");

    // Second quota error updates existing task in place rather than inserting a second task
    context.handleScriptError(null, {}, "Gemini API Quota Exhausted (Pipeline Paused)", new Error("429 RPD limit #2"));
    expect(inserts).toBe(1);
    expect(patches).toBe(1);
    expect(openTasks.length).toBe(1);
    expect(openTasks[0]!.notes).toContain("429 RPD limit #2");
  });

  test("handleScriptError applies the daily LAST_ALERT guard on the SparkCore path so a Tasks outage emails once per day", () => {
    const emails: string[] = [];
    let insertCalls = 0;

    const { context } = loadGasContext("writing-style-index", {
      Tasks: {
        newTask: () => ({}),
        Tasks: {
          list: () => {
            throw new Error("Tasks API 503");
          },
          insert: () => {
            insertCalls++;
            throw new Error("Tasks API 503");
          },
        },
      },
      GmailApp: {
        sendEmail: (_to: string, subject: string) => {
          emails.push(subject);
        },
      },
    });

    for (let i = 1; i <= 3; i++) {
      context.handleScriptError(null, {}, "Processing Failed: file_" + i, new Error("boom " + i));
    }

    expect(insertCalls).toBe(1);
    expect(emails.length).toBe(1);
    expect(emails[0]).toContain("Processing Failed: file_1");
  });
});

describe("3. Drive Tagging Automation (Code.js)", () => {
  test("getQueuedFileIds prevents duplicate queueing and extractFileTextSnippet avoids raw PDF bytes", () => {
    const { context } = loadGasContext("drive-tagging");

    const mockQueueSheet = {
      getLastRow: () => 3,
      getRange: () => ({
        getValues: () => [["file_id_1"], ["file_id_2"]],
      }),
    };
    const queued: Set<string> = context.getQueuedFileIds(mockQueueSheet);
    expect(queued.has("file_id_1")).toBe(true);
    expect(queued.has("file_id_2")).toBe(true);

    // PDF file fallback in extractFileTextSnippet should return file name, not blob string
    let blobCalled = false;
    const pdfFile = {
      getMimeType: () => "application/pdf",
      getName: () => "Sample_Architecture_Spec.pdf",
      getBlob: () => {
        blobCalled = true;
        return { getDataAsString: () => "%PDF-1.5 binary garbage" };
      },
    };
    const snippet = context.extractFileTextSnippet(pdfFile, 100);
    expect(blobCalled).toBe(false);
    expect(snippet).toBe("Sample_Architecture_Spec.pdf");
  });

  test("classifyFileWithGemini cascades through dynamic model ladder on HTTP 429 quota exhaustion and records model used", () => {
    const attemptedUrls: string[] = [];
    const { context, logs } = loadGasContext("drive-tagging", {
      PropertiesService: createPropertiesServiceMock({
        GEMINI_API_KEY: "fake_key_tagging",
        GEMINI_MODEL_LADDER: "gemini-2.5-flash,gemini-2.5-flash-lite",
      }),
      UrlFetchApp: createUrlFetchAppMock((url) => {
        attemptedUrls.push(url);
        if (url.includes("gemini-2.5-flash:")) {
          return createHttpResponse(429, { error: { code: 429, message: "RESOURCE_EXHAUSTED" } });
        }
        if (url.includes("gemini-2.5-flash-lite:")) {
          return createGeminiCandidateResponse({
            doc_type: "Campaign Setting Guide",
            existing_tags: ["Worldbuilding", "Lore"],
            new_tags: [],
            confidence: 0.95,
            reasoning: "Detailed architectural lore of the campaign setting.",
          });
        }
        return createHttpResponse(500, "error");
      }),
      Utilities: createUtilitiesMock(),
    });

    const mockDocFile = {
      getId: () => "doc_123",
      getName: () => "Vasloria_Guide.gdoc",
      getMimeType: () => "text/plain",
      getBlob: () => ({ getDataAsString: () => "Vasloria is a high-medieval province in northern Aemoh." }),
    };

    const res = context.classifyFileWithGemini(mockDocFile, ["Worldbuilding", "Lore", "Rules"]);
    expect(res).not.toBeNull();
    expect(res.doc_type).toBe("Campaign Setting Guide");
    expect(res.existing_tags).toEqual(["Worldbuilding", "Lore"]);
    expect(res._modelUsed).toBe("gemini-2.5-flash-lite");
    expect(logs.some((l: string) => l.includes('[MODEL_LADDER_ROTATE] Model "gemini-2.5-flash" quota exhausted (HTTP 429)'))).toBe(true);
    expect(logs.some((l: string) => l.includes('[SUCCESS] Extracted tags using model: "gemini-2.5-flash-lite"'))).toBe(true);
  });

  test("discoverAvailableModels and isDailyQuotaError work identically across sister projects", () => {
    const mockModelsResponse = {
      models: [
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
        { name: "models/imagen-3.0-generate-002", supportedGenerationMethods: ["generateImages"] },
        { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
      ]
    };

    const { context } = loadGasContext("drive-tagging", {
      UrlFetchApp: createUrlFetchAppMock(() => createHttpResponse(200, mockModelsResponse)),
      CacheService: createCacheServiceMock({}, { disabled: true }),
    });

    const discovered = context.discoverAvailableModels("key");
    expect(discovered).toEqual(["gemini-2.5-flash", "gemini-2.5-flash-lite"]);

    expect(context.isDailyQuotaError(429, "Quota exceeded for quota metric 'GenerateContent requests per day'")).toBe(true);
    expect(context.isDailyQuotaError(429, "Rate limit reached per minute")).toBe(false);
  });

  test("syncApprovedTagsFromSheet batches status updates and appends once per target sheet", () => {
    const getRangeListCalls: { a1s: string[]; value: string }[] = [];
    const batchAppendCalls: { sheet: string; rows: any[][] }[] = [];
    const fileDescriptions: Record<string, string> = {};

    const queueSheet = {
      name: "Review_Queue",
      getLastRow: () => 4,
      getDataRange: () => ({
        getValues: () => [
          ["Name", "URL", "FileId", "AI DocType", "AI Existing", "AI New", "Conf", "Action", "Final DocType", "Final Tags", "Reasoning", "Status"],
          ["Doc1", "u1", "f1", "Note", "alpha", "beta", 0.9, "Approved with Corrections", "Note", "alpha, beta, gamma", "r1", "PENDING_REVIEW"],
          ["Doc2", "u2", "f2", "Guide", "delta", "", 0.9, "Approved", "Guide", "delta, epsilon", "r2", "PENDING_REVIEW"],
          ["Doc3", "u3", "f3", "Draft", "", "", 0.5, "Rejected", "Draft", "", "r3", "PENDING_REVIEW"],
        ],
      }),
      getRangeList: (a1s: string[]) => ({
        setValue: (value: string) => {
          getRangeListCalls.push({ a1s, value });
        },
      }),
    };
    const taxonomySheet = {
      name: "Tag_Taxonomy_Master",
      getLastRow: () => 2,
      getDataRange: () => ({
        getValues: () => [["Tag"], ["alpha"]],
      }),
    };
    const evalsSheet = {
      name: "Evals_and_Corrections_Log",
      getLastRow: () => 1,
    };

    const { context } = loadGasContext("drive-tagging", {
      SpreadsheetApp: {
        openById: () => ({
          getSheetByName: (name: string) => {
            if (name === "Review_Queue") return queueSheet;
            if (name === "Tag_Taxonomy_Master") return taxonomySheet;
            if (name === "Evals_and_Corrections_Log") return evalsSheet;
            return null;
          },
        }),
      },
      DriveApp: {
        getFileById: (id: string) => ({
          setDescription: (desc: string) => {
            fileDescriptions[id] = desc;
          },
        }),
      },
    });
    context.SparkCore.SheetKit.batchAppendRows = (sheet: any, rows: any[][]) => {
      batchAppendCalls.push({ sheet: sheet.name, rows });
    };

    context.syncApprovedTagsFromSheet();

    expect(Object.keys(fileDescriptions)).toEqual(["f1", "f2"]);
    expect(getRangeListCalls).toEqual([
      { a1s: ["L2", "L3"], value: "COMPLETED" },
      { a1s: ["L4"], value: "REJECTED" },
    ]);
    const taxCalls = batchAppendCalls.filter((c) => c.sheet === "Tag_Taxonomy_Master");
    expect(taxCalls.length).toBe(1);
    expect(taxCalls[0]!.rows.length).toBe(4); // beta, gamma, delta, epsilon
    const evalCalls = batchAppendCalls.filter((c) => c.sheet === "Evals_and_Corrections_Log");
    expect(evalCalls.length).toBe(1);
    expect(evalCalls[0]!.rows.length).toBe(2); // Doc1 (Correction) + Doc2 (Tag Refinement)
  });
});

describe("4. Semantic Knowledge Graph Ingestion (Code.js)", () => {
  test("generateCypherSeed produces idempotent MERGE statements for vertices and relationships", () => {
    const { context } = loadGasContext("knowledge-graph-ingestion");

    const sampleGraphData = {
      entities: [
        { name: "James Introcaso", type: "Character", description: "Lead Designer at MCDM" },
        { name: "MCDM", type: "Faction", description: "Publishing studio" },
        { name: "O'Reilly Hall", type: "Location" },
      ],
      relationships: [
        { source: "James Introcaso", target: "MCDM", type: "ALLIED_WITH" },
        { source: "James Introcaso", target: "O'Reilly Hall", type: "LOCATED_IN" },
      ],
    };

    const cypher = context.generateCypherSeed("sample_session.md", sampleGraphData);

    // Verify MERGE statements for vertices (avoiding ArcadeDB UNIQUE index collisions)
    expect(cypher).toContain("MERGE (jamesintrocaso:Character {name: 'James Introcaso', description: 'Lead Designer at MCDM'})");
    expect(cypher).toContain("MERGE (mcdm:Faction {name: 'MCDM', description: 'Publishing studio'})");
    expect(cypher).toContain("MERGE (oreillyhall:Location {name: 'O\\'Reilly Hall'})");

    // Verify relationships use MATCH ... MERGE pattern
    expect(cypher).toContain("MATCH (src:Character {name: 'James Introcaso'}), (tgt:Faction {name: 'MCDM'})");
    expect(cypher).toContain("MERGE (src)-[:ALLIED_WITH]->(tgt);");
    expect(cypher).toContain("MATCH (src:Character {name: 'James Introcaso'}), (tgt:Location {name: 'O\\'Reilly Hall'})");
    expect(cypher).toContain("MERGE (src)-[:LOCATED_IN]->(tgt);");

    // Verify header comments
    expect(cypher).toContain("Auto-generated OpenCypher Migration Script: sample_session.md");
  });

  test("isAlreadyIngested detects schema_v metadata to ensure zero-token screening", () => {
    const { context } = loadGasContext("knowledge-graph-ingestion");

    const ingestedFile = {
      getDescription: () => JSON.stringify({
        schema_v: 1,
        kg_ingested: true,
        entities_count: 5,
        relationships_count: 3,
        seed_file: "03_ingested_20261030_120000.cypher",
      }),
    };
    expect(context.isAlreadyIngested(ingestedFile)).toBe(true);

    const uningestedFile = {
      getDescription: () => "Raw file uploaded from Drive without metadata",
    };
    expect(context.isAlreadyIngested(uningestedFile)).toBe(false);

    const emptyDescFile = {
      getDescription: () => "",
    };
    expect(context.isAlreadyIngested(emptyDescFile)).toBe(false);
  });

  test("buildGeminiPayload packages PDF via multimodal inlineData and plain text via text part", () => {
    let base64Called = false;
    const { context } = loadGasContext("knowledge-graph-ingestion", {
      Utilities: {
        formatDate: () => "2026-10-30",
        base64Encode: (b: any) => {
          base64Called = true;
          return "MOCK_BASE64_BYTES";
        },
      },
    });

    // 1. PDF handling
    const mockPdfFile = {
      getName: () => "campaign_guide.pdf",
      getId: () => "pdf_file_123",
      getBlob: () => ({
        getBytes: () => [37, 80, 68, 70], // %PDF
      }),
    };
    const pdfPayload = context.buildGeminiPayload(mockPdfFile, "application/pdf", false, false, true);
    expect(base64Called).toBe(true);
    expect(pdfPayload.contents[0].parts[0].inlineData.mimeType).toBe("application/pdf");
    expect(pdfPayload.contents[0].parts[0].inlineData.data).toBe("MOCK_BASE64_BYTES");

    // 2. Plain Text handling
    const mockTextFile = {
      getName: () => "session_notes.md",
      getId: () => "txt_file_456",
      getBlob: () => ({
        getDataAsString: () => "The heroes traveled through the Misty Forest and encountered the Shadow Druids at midnight.",
      }),
    };
    const textPayload = context.buildGeminiPayload(mockTextFile, "text/plain", false, true, false);
    expect(textPayload.contents[0].parts[0].text).toContain("Misty Forest");
  });

  test("getKGConfig reads from ScriptProperties with safe defaults", () => {
    const { context } = loadGasContext("knowledge-graph-ingestion", {
      PropertiesService: createPropertiesServiceMock({
        GEMINI_API_KEY: "AIzaSyFakeKey123",
        SOURCE_FOLDER_ID: "source_folder_456",
      }),
    });

    const cfg = context.getKGConfig();
    expect(cfg.apiKey).toBe("AIzaSyFakeKey123");
    expect(cfg.sourceFolderId).toBe("source_folder_456");
    expect(cfg.seedsFolderId).toBe("1v9uyJ_rnGGUsuytisYKH6YcM1nF60dkT");
    expect(cfg.modelName).toBe(context.SparkCore.DEFAULT_MODEL_LADDER[0]);
  });

  test("testKGIngestionDryRun audits source folder and seed folder without modifying files", () => {
    const mockFiles = [
      {
        getName: () => "Arcadia_Issue_1.pdf",
        getId: () => "file_1",
        getDescription: () => JSON.stringify({ schema_v: 1, kg_ingested: true }),
      },
      {
        getName: () => "Session_Notes_12.md",
        getId: () => "file_2",
        getDescription: () => "",
      },
    ];

    let fileIdx = 0;
    const mockSourceFolder = {
      getId: () => "1AYeQE47BeJdxwAAa3x5_Z2_hTmyq9NVz",
      getName: () => "MCDM Archive",
      getFiles: () => ({
        hasNext: () => fileIdx < mockFiles.length,
        next: () => mockFiles[fileIdx++],
      }),
      getFolders: () => ({
        hasNext: () => false,
        next: () => null,
      }),
    };

    const mockSeedsFolder = {
      getId: () => "1v9uyJ_rnGGUsuytisYKH6YcM1nF60dkT",
      getName: () => "seeds",
    };

    const { context, logs } = loadGasContext("knowledge-graph-ingestion", {
      PropertiesService: createPropertiesServiceMock({ GEMINI_API_KEY: "AIzaSyFakeKey123" }),
      DriveApp: {
        getFolderById: (id: string) => {
          if (id === "1AYeQE47BeJdxwAAa3x5_Z2_hTmyq9NVz") return mockSourceFolder;
          if (id === "1v9uyJ_rnGGUsuytisYKH6YcM1nF60dkT") return mockSeedsFolder;
          throw new Error("Folder not found: " + id);
        },
      },
    });

    const result = context.testKGIngestionDryRun();
    expect(result.apiKeyConfigured).toBe(true);
    expect(result.sourceFolder).toBe("MCDM Archive");
    expect(result.totalFolders).toBe(1);
    expect(result.totalFiles).toBe(2);
    expect(result.ingestedFiles).toBe(1);
    expect(result.pendingFiles).toBe(1);
    expect(result.seedsFolder).toBe("seeds");
    expect(logs.some((l: string) => l.includes("Recursive Tree Stats: 1 folders, 2 total files"))).toBe(true);
  });

  test("runIngestionPipeline recursively crawls nested subfolders and processes eligible files in child folders", () => {
    let arcadiaFileIdx = 0;
    let createdSeedName = "";
    let createdSeedContent = "";

    const arcadiaFile = {
      getId: () => "arcadia_file_10",
      getName: () => "Arcadia-10_Color.pdf",
      getMimeType: () => "application/pdf",
      getSize: () => 8.5 * 1024 * 1024, // 8.5 MB
      getBlob: () => ({
        getBytes: () => [1, 2, 3],
      }),
      getDescription: () => "",
      setDescription: (_d: string) => {},
    };

    const mockArcadiaFolder = {
      getId: () => "folder_arcadia",
      getName: () => "Arcadia",
      getFiles: () => ({
        hasNext: () => arcadiaFileIdx < 1,
        next: () => {
          arcadiaFileIdx++;
          return arcadiaFile;
        },
      }),
      getFolders: () => ({
        hasNext: () => false,
        next: () => null,
      }),
    };

    let rootSubfoldersIdx = 0;
    const mockRootFolder = {
      getId: () => "1AYeQE47BeJdxwAAa3x5_Z2_hTmyq9NVz",
      getName: () => "MCDM Archive",
      getFiles: () => ({
        hasNext: () => false, // No files directly in root
        next: () => null,
      }),
      getFolders: () => ({
        hasNext: () => rootSubfoldersIdx < 1,
        next: () => {
          rootSubfoldersIdx++;
          return mockArcadiaFolder;
        },
      }),
    };

    const mockSeedsFolder = {
      getId: () => "1v9uyJ_rnGGUsuytisYKH6YcM1nF60dkT",
      getName: () => "seeds",
      createFile: (name: string, content: string, _type: any) => {
        createdSeedName = name;
        createdSeedContent = content;
      },
    };

    const { context, logs } = loadGasContext("knowledge-graph-ingestion", {
      PropertiesService: createPropertiesServiceMock({ GEMINI_API_KEY: "AIzaSyFakeKey123" }),
      DriveApp: {
        getFolderById: (id: string) => {
          if (id === "1AYeQE47BeJdxwAAa3x5_Z2_hTmyq9NVz") return mockRootFolder;
          if (id === "1v9uyJ_rnGGUsuytisYKH6YcM1nF60dkT") return mockSeedsFolder;
          throw new Error("Folder not found: " + id);
        },
      },
      UrlFetchApp: createUrlFetchAppMock((url) => {
        if (url.includes("/v1beta/models?key=")) {
          return createHttpResponse(200, {
            models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }],
          });
        }
        if (url.includes(":generateContent")) {
          return createGeminiCandidateResponse({
            entities: [{ name: "Workshop Watching", type: "Item", description: "Arcadia article" }],
            relationships: [],
          });
        }
        return createHttpResponse(404, "Not found");
      }),
      Utilities: createUtilitiesMock({
        formatDate: () => "20261031_211500",
        base64Encode: () => "base64data",
      }),
    });

    const res = context.runIngestionPipeline();
    expect(res.status).toBe("SUCCESS");
    expect(res.processed).toBe(1);
    expect(createdSeedName).toBe("03_ingested_20261031_211500.cypher");
    expect(createdSeedContent).toContain("Workshop Watching");
    expect(logs.some((l: string) => l.includes('[CRAWL] Scanning folder: "MCDM Archive"'))).toBe(true);
    expect(logs.some((l: string) => l.includes('[CRAWL] Scanning folder: "Arcadia"'))).toBe(true);
    expect(logs.some((l: string) => l.includes('[SUCCESS] Created OpenCypher seed file: 03_ingested_20261031_211500.cypher'))).toBe(true);
  });

  test("setupKGTriggers replaces existing triggers and creates a 30-minute interval trigger", () => {
    let deletedCount = 0;
    let createdTrigger: any = null;

    const mockTriggers = [
      { getHandlerFunction: () => "runIngestionPipeline" },
      { getHandlerFunction: () => "someOtherHandler" },
    ];

    const { context, logs } = loadGasContext("knowledge-graph-ingestion", {
      ScriptApp: {
        getProjectTriggers: () => mockTriggers,
        deleteTrigger: (_t: any) => { deletedCount++; },
        newTrigger: (handler: string) => ({
          timeBased: () => ({
            everyMinutes: (m: number) => ({
              create: () => {
                createdTrigger = { handler, intervalMinutes: m };
                return createdTrigger;
              },
            }),
          }),
        }),
      },
    });

    context.setupKGTriggers();
    expect(deletedCount).toBe(1);
    expect(createdTrigger).toEqual({ handler: "runIngestionPipeline", intervalMinutes: 30 });
    expect(logs.some((l: string) => l.includes("[SUCCESS] Installed 30-minute recurring time trigger"))).toBe(true);
  });

  test("callGeminiAPI cascades to fallback models on HTTP 429 quota exhaustion", () => {
    const attemptedUrls: string[] = [];
    let sleepCalled = false;

    const urlFetchApp = createUrlFetchAppMock((url) => {
      attemptedUrls.push(url);
      if (url.includes("gemini-2.5-flash:")) {
        // Primary model is rate-limited (HTTP 429)
        return createHttpResponse(429, { error: { code: 429, message: "RESOURCE_EXHAUSTED" } });
      }
      if (url.includes("gemini-2.5-flash-lite:")) {
        // Fallback Tier 2 succeeds
        return createGeminiCandidateResponse({
          entities: [{ name: "Matthew Colville", type: "Character" }],
          relationships: [],
        });
      }
      return createHttpResponse(500, "error");
    });

    const { context, logs } = loadGasContext("knowledge-graph-ingestion", {
      UrlFetchApp: urlFetchApp,
      Utilities: createUtilitiesMock({
        sleep: (_ms: number) => { sleepCalled = true; },
      }),
    });

    const result = context.callGeminiAPI({ test: "payload" }, "fake_api_key", [
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite"
    ]);

    expect(sleepCalled).toBe(true);
    expect(result).not.toBeNull();
    expect(result.entities[0].name).toBe("Matthew Colville");
    // Verify rotation occurred from flash -> flash-lite
    expect(attemptedUrls.filter(u => u.includes("gemini-2.5-flash:")).length).toBe(2); // Initial + 1 backoff retry
    expect(attemptedUrls.filter(u => u.includes("gemini-2.5-flash-lite:")).length).toBe(1);
    expect(logs.some((l: string) => l.includes('[MODEL_LADDER_ROTATE] Model "gemini-2.5-flash" quota exhausted (HTTP 429)'))).toBe(true);
    expect(logs.some((l: string) => l.includes('[SUCCESS] Extracted graph entities using model: "gemini-2.5-flash-lite"'))).toBe(true);
  });

  test("callGeminiAPI handles exhaustion of entire ladder gracefully without crashing", () => {
    const attemptedModels: string[] = [];

    const urlFetchApp = createUrlFetchAppMock((url) => {
      const match = url.match(/models\/([^:]+):/);
      if (match && match[1]) attemptedModels.push(match[1]);
      return createHttpResponse(429, { error: { code: 429, message: "RESOURCE_EXHAUSTED" } });
    });

    const { context, logs } = loadGasContext("knowledge-graph-ingestion", {
      UrlFetchApp: urlFetchApp,
      Utilities: createUtilitiesMock(),
    });

    const ladder = ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-1.5-flash"];
    const result = context.callGeminiAPI({ test: "payload" }, "fake_api_key", ladder);

    expect(result).toBeNull();
    expect(logs.some((l: string) => l.includes("[MODEL_LADDER_EXHAUSTED]"))).toBe(true);
  });

  test("discoverAvailableModels dynamically queries, filters non-text/embedding models, and ranks multimodal candidates", () => {
    const mockModelsResponse = {
      models: [
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
        { name: "models/imagen-3.0-generate-002", supportedGenerationMethods: ["generateImages"] },
        { name: "models/gemini-2.5-flash-preview-tts", supportedGenerationMethods: ["generateContent"] },
        { name: "models/lyria-3.5", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.5-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-4-argon", supportedGenerationMethods: ["generateContent"] },
      ]
    };

    const { context } = loadGasContext("knowledge-graph-ingestion", {
      UrlFetchApp: createUrlFetchAppMock((url) => {
        if (url.includes("/v1beta/models")) {
          return createHttpResponse(200, mockModelsResponse);
        }
        return createHttpResponse(404, "Not found");
      }),
      CacheService: createCacheServiceMock({}, { disabled: true }),
    });

    const discovered = context.discoverAvailableModels("test_api_key");
    // Should filter out text-embedding, imagen, tts, lyria, leaving only gemini multimodal models ranked by priority
    expect(discovered).toEqual([
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-3.5-flash",
      "gemini-2.5-pro",
      "gemini-4-argon"
    ]);
  });

  test("isDailyQuotaError correctly differentiates daily rate limit (RPD) from per-minute limit (RPM)", () => {
    const { context } = loadGasContext("knowledge-graph-ingestion");

    const dailyError = JSON.stringify({
      error: {
        code: 429,
        message: "Quota exceeded for quota metric 'GenerateContent requests' and limit 'GenerateContent requests per day' of service 'generativelanguage.googleapis.com'",
        status: "RESOURCE_EXHAUSTED"
      }
    });

    const rpmError = JSON.stringify({
      error: {
        code: 429,
        message: "Resource exhausted. Quota exceeded for quota metric 'Queries' and limit 'Queries per minute'",
        status: "RESOURCE_EXHAUSTED"
      }
    });

    expect(context.isDailyQuotaError(429, dailyError)).toBe(true);
    expect(context.isDailyQuotaError(429, rpmError)).toBe(false);
    expect(context.isDailyQuotaError(200, dailyError)).toBe(false);
  });

  test("callGeminiAPI bans daily-exhausted models and skips them on subsequent invocations", () => {
    const cacheService = createCacheServiceMock();
    const scriptCacheStore = cacheService.store;
    const propertiesService = createPropertiesServiceMock();
    const attemptedUrls: string[] = [];

    const urlFetchApp = createUrlFetchAppMock((url) => {
      attemptedUrls.push(url);
      if (url.includes("gemini-2.5-flash:")) {
        // Returns explicit daily quota exhaustion error
        return createHttpResponse(429, {
          error: {
            code: 429,
            message: "Quota exceeded for quota metric 'GenerateContent requests per day' (Free tier per day limit reached)",
            status: "RESOURCE_EXHAUSTED",
          },
        });
      }
      if (url.includes("gemini-2.5-flash-lite:")) {
        return createGeminiCandidateResponse({
          entities: [{ name: "Ajax", type: "Character" }],
          relationships: [],
        });
      }
      return createHttpResponse(500, "error");
    });

    const { context, logs } = loadGasContext("knowledge-graph-ingestion", {
      UrlFetchApp: urlFetchApp,
      CacheService: cacheService,
      PropertiesService: propertiesService,
      Utilities: createUtilitiesMock(),
    });

    // 1st run: gemini-2.5-flash hits daily limit, fails over immediately to gemini-2.5-flash-lite
    const ladder = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
    const res1 = context.callGeminiAPI({ doc: 1 }, "key_123", ladder);
    expect(res1).not.toBeNull();
    expect(res1.entities[0].name).toBe("Ajax");
    expect(logs.some((l: string) => l.includes('[DAILY_LIMIT_EXCEEDED] Model "gemini-2.5-flash" hit daily quota limit'))).toBe(true);

    // Verify model was marked exhausted in cache and properties
    expect(scriptCacheStore["DAILY_EXHAUSTED_gemini-2.5-flash"]).toBe("true");
    expect(context.isModelDailyExhausted("gemini-2.5-flash")).toBe(true);

    // 2nd run: Calling getDynamicModelLadder automatically filters out the daily-exhausted model
    const dynamicLadder = context.getDynamicModelLadder("key_123", ladder);
    expect(dynamicLadder).toEqual(["gemini-2.5-flash-lite"]);

    // Subsequent callGeminiAPI directly starts with gemini-2.5-flash-lite without wasting a call on flash!
    const attemptedCountBeforeRes2 = attemptedUrls.length;
    const res2 = context.callGeminiAPI({ doc: 2 }, "key_123", ladder);
    expect(res2).not.toBeNull();
    // Only 1 fetch should have occurred for res2 (directly calling gemini-2.5-flash-lite)
    expect(attemptedUrls.length).toBe(attemptedCountBeforeRes2 + 1);
    expect(attemptedUrls[attemptedUrls.length - 1]).toContain("gemini-2.5-flash-lite:");
  });
});

describe("5. Shared Script Lock (SparkCore.Harness.withScriptLock)", () => {
  test("all 4 remaining pipelines skip cleanly when script lock is contended", () => {
    const contendedLock = {
      LockService: {
        getScriptLock: () => ({
          tryLock: () => false,
          releaseLock: () => {
            throw new Error("releaseLock must not be called when lock was not acquired");
          },
        }),
      },
    };

    const driveTagging = loadGasContext("drive-tagging", contendedLock);
    expect(driveTagging.context.scanAndTagDriveFiles()).toBeUndefined();
    expect(driveTagging.context.syncApprovedTagsFromSheet()).toBeUndefined();
    expect(driveTagging.logs.some((l: string) => l.includes("scanAndTagDriveFiles"))).toBe(true);
    expect(driveTagging.logs.some((l: string) => l.includes("syncApprovedTagsFromSheet"))).toBe(true);

    const kg = loadGasContext("knowledge-graph-ingestion", contendedLock);
    expect(kg.context.runIngestionPipeline()).toEqual({ status: "LOCKED" });
    expect(kg.logs.some((l: string) => l.includes("runIngestionPipeline"))).toBe(true);

    const receipts = loadGasContext("receipts-ingestion", contendedLock);
    expect(receipts.context.runDailyReceiptIngestion()).toBeUndefined();
    expect(receipts.logs.some((l: string) => l.includes("runDailyReceiptIngestion"))).toBe(true);

    const gtd = loadGasContext("gtd-state-machine", contendedLock);
    expect(gtd.context.runDailyGtdTriage()).toEqual({ status: "LOCKED" });
    expect(gtd.context.runWeeklyGtdAudit()).toEqual({ status: "LOCKED" });
    expect(gtd.context.runWeeklySubscriptionAudit()).toEqual({ status: "LOCKED" });
    expect(gtd.context.runWeeklyPaidSubscriptionAudit()).toEqual({ status: "LOCKED" });
    expect(gtd.logs.some((l: string) => l.includes("runDailyGtdTriage"))).toBe(true);
    expect(gtd.logs.some((l: string) => l.includes("runWeeklyGtdAudit"))).toBe(true);
    expect(gtd.logs.some((l: string) => l.includes("runWeeklySubscriptionAudit"))).toBe(true);
    expect(gtd.logs.some((l: string) => l.includes("runWeeklyPaidSubscriptionAudit"))).toBe(true);
  });
});
