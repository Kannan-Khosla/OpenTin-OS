# Preparing OpenTin's 2025 GST/HST working copy

The historical-preparation feature is built and tested locally. The acceptance contract is [GST_CONTRACT.md](GST_CONTRACT.md); this guide explains the workflow and its limits. Deployment and preparation of the client's actual return are separate steps.

OpenTin prepares historical Alberta Regular Method working papers. It does not submit to CRA, pay a balance, alter the existing transaction ledgers, or require WooCommerce/ERPNext. A locally approved package means the preparation checks passed and an owner froze that version; it does not mean CRA accepted a return.

## Collect the client's setup information

- Legal business name and the complete GST/HST account number: nine-digit business number, `RT`, and four-digit account suffix.
- GST registration effective date.
- Actual CRA reporting frequency and exact start/end dates for the period ending in 2025. Do not assume a calendar-year annual return solely because the records are for 2025.
- Intended filing date, original/unfiled-return confirmation and confirmation that the business is an ordinary commercial business outside special filing regimes.
- Any earlier ITCs, credits, rebates, instalments, bad-debt claims, import/self-assessment amounts or property transactions affecting this return, with their original-period and claim history.

Alberta, CAD and Regular Method are already the supported defaults. Missing facts remain unresolved; the software must not invent them. A period ending outside 2025 or a special filing regime requires a different preparation scope.

## Collect the historical records

- All sales invoices and receipts, including cash and unpaid invoices, returns and credit/debit notes. Keep payment/due-date information needed to establish the tax point.
- Purchase invoices, expense receipts and supplier credit notes. Keep supplier registration, buyer information and payment terms where required for the ITC documentation thresholds.
- Bank and credit-card statements covering the complete reporting period, with opening/closing balances, and a record of cash, unpaid, noncash and outside-period settlements.
- Earlier filed returns and claim schedules needed to prove that earlier tax/ITCs were or were not already accounted for. For instalments, keep payment evidence and the account allocation.
- Supporting calculations for mixed commercial/personal use, meals, capital property, vehicles, pre-registration purchases, prior ITCs, bad debts, rebates and other special cases.
- Evidence of qualifying goods/payment/delivery for any 2025 GST/HST tax-break treatment; the dates alone do not establish eligibility.

Original documents must be retained with the client's records. Bulk intake accepts PDF, JPEG/PNG, TXT, CSV, XLSX, QIF and ZIP and extracts text/tables, using private server-side OCR where available. Extraction does not determine tax eligibility. The separate checked PDF/JPEG/PNG attachment workflow can retain small originals within its existing limits.

## Preparation workflow

1. Open Accounting → 2025 GST/HST and create a historical file for the legal business and CRA period. This file is separate from current demo, WooCommerce and provider records.
2. Complete the profile. In Sources & evidence, select multiple files or a folder for bulk extraction, then review every durable source as described below. The existing exact-template CSV preview and manual source editor remain available.
3. Review the tax classification and tax point for each source. Recorded invoice amounts and bank cash remain distinct from reviewed collectible tax/eligible ITCs. A sale's unpaid status does not automatically exclude its tax.
4. Add bank/credit-card accounts, statement coverage and opening/closing balances. Import or enter signed movements: receipts positive, payments negative. Allocate them to source records. Split/grouped deposits can include separately recorded fees.
5. Explain remaining cash, unpaid, outside-period and noncash settlements. Classify genuinely unrelated personal/transfer/non-GST statement rows with a reviewed reason. Resolve variances and over-allocations.
6. Add supported adjustments with their source reference, evidence, eligibility review and history. Review every blocker and explicitly confirm completeness and prior claims.
7. An owner approves a completed, reconciled version. Download the working copy and portable evidence package, check them against the records, and have the client/accountant transfer the reviewed figures into their filing service. Nothing is sent to CRA by OpenTin.
8. Reopen with a reason to correct an approved file. Earlier frozen versions remain available for provenance; they do not establish that anything was filed.

## Report interpretation

The standard return mode preserves exact revenue cents and rounds return line 101 to the nearest whole dollar. Tax and ITC lines retain cents. Lines 112 and 113A/B/C are worksheet calculations; they are not represented as required electronic-entry fields. Optional 90/91/102 sales-breakdown mode is outside this release.

Draft downloads contain their unresolved blockers. Approved downloads identify the frozen revision, approver, time, rules version and SHA-256 digest. The native PDF fills the bundled CRA GST/HST Return Working Copy and appends OpenTin preparation provenance. It preserves the government's warning: do not use the working copy to file a return or make a payment. The due-date box stays blank because the intended filing date is not a verified CRA due date. Line 101 uses whole dollars; all other return lines retain cents. Interactive form values and appearances agree with the selected snapshot, with XFA and calculation actions removed so viewers cannot overwrite frozen figures.

Download the CRA working-copy PDF separately from the supporting ZIP. The ZIP continues to supply the exact snapshot, approval metadata, CSV ledgers, reconciliation, provenance and available evidence. Selecting an earlier approval downloads that frozen version even after reopening. Neither download submits a return. No `.tax` output, CRA credentials, certification flow or filing transport is provided.

PDF generation uses the existing Python runtime (`OPENTIN_GST_PYTHON`, then `OPENTIN_PYTHON`, then `python3`) with pinned `pypdf` and `reportlab` dependencies. The official blank template and its source URL/SHA-256 manifest are bundled under `server/forms/`; no template is fetched during preparation. Rendering is limited to two concurrent workers, 15 seconds, a 512 KiB printable summary, 20 provenance pages and 8 MiB output. Up to 100 blockers appear in the PDF; the exact JSON and supporting ZIP retain every blocker. Capacity and runtime failures are explicit errors.

The existing CRA/provenance fonts support printable Windows-1252 text, including ordinary French accents. Characters those fonts cannot reproduce, embedded controls such as line breaks or tabs, and identity text too long to fit cause an explicit HTTP 409 error. Names and stored preparation facts are never shortened or substituted to make the PDF succeed. Use HTML, CSV or exact JSON downloads when the PDF cannot preserve the text.

## Supported intake and limits

### Bulk extraction and review

Use the existing shared sign-in with an enabled owner or bookkeeper account. Choose files or a folder in the intended historical file's Sources & evidence step. Folder selection retains browser-provided relative paths; if unavailable in a browser, select multiple files. Every selected source appears in a paged list, including oversized and unsupported sources. Processing sends sequential 1 MiB chunks and completes one source's extraction/commit before starting the next. Progress shows upload bytes, extracted documents/pages, state and committed counts. Committing extraction adds private review documents only; it creates no invoices, bank movements, tax eligibility or attestations.

OpenTin processes uploads privately on its server (the local development server or deployed OpenTin host), with no external OCR service. It removes temporary uploaded originals and extraction scratch files after processing, cancellation or expiry. The historical GST file durably retains extracted text, tables, warnings, SHA-256 digests and every path/container alias. The operator must keep the originals; the extracted queue is not an original-document archive. Checked attachments remain a separate retention feature.

Sources over 96 MiB are rejected visibly; split them deliberately and select the new files. Unsupported, corrupt, encrypted or partial sources are never silently skipped. A failed extraction can be retried, or deliberately kept as a failed pending source for an explicit review decision. Exact byte duplicates retain one durable document and every alias. Different byte copies with similar financial facts require manual duplicate review. A successful retry may refresh pending extraction facts; it does not overwrite an already reviewed decision or create financial records automatically.

Images retain the existing acceptance limits of 25 million pixels and 12,000 pixels per side. Above eight million pixels, local libvips streams the validated PNG/JPEG through a private uncompressed tiled TIFF intermediate to an aspect-preserving OCR raster of at most eight million pixels, with an explicit resampling/review warning. The accepted source bytes, digest and provenance remain unchanged. Smaller safe images use their byte-identical private source; PDF raster images pass through the same OCR limit. Large progressive/interlaced/animated images remain accounted evidence with an explicit partial-extraction warning; bounded OCR is not attempted. Baseline JPEGs with harmless data after a valid end marker use strict sanitized decoding, with an explicit trailing-data review warning; the original checksum includes those bytes. Truncated or corrupt JPEGs remain explicit incomplete evidence rather than reaching OCR as original bytes. Missing or failing preprocessing tools never trigger full-resolution Pillow decoding. Compare recognized values against the retained original, especially small print or resampled sources; unresolved extraction requires a deliberate review decision or manual record preparation.

Use Cancel processing to stop work and remove temporary bytes. `cleaning` means the worker/removal is still settling. `cleanup_failed` withholds extracted results and prevents commit; use Retry cleanup. A failed cleanup retains server capacity until actual removal succeeds. After a cancellation conflict or lost response, Retry cleanup checks the server job state before retrying cancellation. An already committed job refreshes the same saved historical file and durable queue; a missing job refreshes the file and asks you to inspect that queue before retrying the retained original. Cancelled/expired jobs leave the cleanup loop. Recovery never starts extraction or commits a source on your behalf. Network interruptions retain the selected original/job for retry, and the server's received-byte offset controls resumption. A lost/expired job requires retrying or reselecting the original. Jobs expire after 30 minutes of inactivity; a server restart loses uncommitted jobs. Committed documents remain in the historical file. Leaving a dirty intake asks for the existing discard confirmation; pending work locks conflicting controls, and unmount/account-context changes abort requests and request cleanup for known jobs.

Search the durable queue by source path, digest, name or any alias/container path. Open a source to see all aliases, parser/OCR warnings, archive children and bounded text/PDF page/table views. Lists and table rows page in groups of 25; table views show eight columns and up to 200 display characters per cell. Text pages show 8,000 characters. Full retained values remain in memory and exact JSON/ZIP exports; display limits do not discard facts. Resolving an archive container does not resolve its pending children.

Every decision requires a reason and an explicit review checkbox, initially unchecked. Included sources must create or link represented historical source/bank records in this file. Prepare manual sources with the same source editor used by ordinary records; these stay staged until the atomic document decision saves. Duplicate sources must link existing represented financial records, never other documents. Supporting/excluded decisions cannot create or link financial records. Pending/failed/partial sources and missing/deleted represented links block approval until deliberately resolved. A review decision does not confirm OCR, tax points, evidence or ITC eligibility by itself. An approved/restored file remains read-only until the existing owner reopen flow permits editing.

For tabular creation, explicitly choose the sheet, header row (or `0` for no header), inclusive first/last rows, selected rows and 1-based column mappings. No row is selected or silently discarded by default. All retained rows, including headings/totals/errors and omissions, are available in the table. Choose source versus bank, date format (ISO, DMY, MDY, Excel 1900 or Excel 1904), and explicitly confirm CAD. Excel serial 60 in the 1900 system is rejected. Money must be exact plain decimal CAD, with at most two decimal places: no currency stripping, guessed separators, exponents or rounding. Source mode requires explicit source kind/tax classification and a purchase category; bank mode requires an existing account and an explicit already-signed, inflow or outflow convention. Invoice amounts and bank cash stay separate.

Preview mapped rows before saving. The existing server CSV validator checks normalized records, capacity and duplicates; errors identify original sheet row numbers. Any selected row error/duplicate blocks atomic creation, with nothing silently dropped. Missing review facts can remain draft blockers. Tax-point, tax-treatment, original-evidence, special-case and settlement confirmations stay unchecked in mapped records. Edit ordinary records later to supply supported facts rather than guessing ITCs from extraction.

The saved review reason includes sheet/range/header/column/date/CAD choices, selected/omitted row counts and identities, and counts for other unmapped sheets. Large noncontiguous selections use an exact compact base64 bitmap: bit `i`, least-significant bit first in each byte, represents retained table row array index `i`; `1` means selected, `0` omitted. The retained extraction supplies original row numbers and complete values. Reasons are limited to 4,000 UTF-8 bytes; atomic review requests to 2 MiB. Capacity errors require a deliberate smaller selection/reason and never partly save. Reload a stale revision, re-preview mapped rows and explicitly review again before retrying.

Durable extraction limits include 2,000 documents, 10,000 aliases, 256 KiB text per document, 100 PDF pages per document, 10,000 rows per table, 100,000 cells across the intake set and 32 MiB extraction JSON. ZIP expansion is bounded to 512 MiB and nesting depth 2; unsafe structures fail explicitly. Existing 16 MiB historical-file and 64 MiB snapshot limits still apply. Exact JSON/ZIP preserve intake metadata; the ZIP includes `intake-index.csv` as a retained-original index.

### Existing exact-template CSV workflow

CSV columns have explicit names and amounts use plain decimal strings, for example `105.00` or signed bank amount `-42.00`. Currency symbols, thousands separators, exponents and fractions beyond two decimal places are rejected. Invoice and statement references must distinguish genuinely separate records. A repeated committed CSV batch does not create duplicate records.

Common source-template fields:

| Field | Meaning |
| --- | --- |
| `kind` | `sale`, `purchase`, `sales_credit`, `purchase_credit`, or `other_revenue`. |
| `net`, `tax`, `otherTax`, `gross` | Nonnegative recorded CAD amounts. All four are required; gross must equal the other three combined. Use explicit `0.00` where the source supports zero. |
| `taxDate` | Reviewed tax-point date, which can differ from invoice or payment date. Use `YYYY-MM-DD`. |
| `documentDate`, `documentNumber`, `party` | Original document date, unique invoice/note reference and counterparty. |
| `taxCode` | Explicit `gst5`, `zero_rated`, `exempt`, `outside_scope`, or `reviewed_other`. Other treatment requires supporting review and explicit figures. |
| `businessUseBps`, `expenseCategory` | Commercial-use basis points (`10000` = 100%, `5000` = 50%) and category: `operating`, `meals`, `capital`, `vehicle`, `ineligible`, or `reviewed_other`. Use the actual supported allocation. |
| `supplierGstNumber`, `buyerName`, `paymentTerms` | ITC documentation facts where the purchase threshold requires them. |
| `evidenceReference`, `evidenceVerified` | Location of retained paper/external original and explicit confirmation it was checked. Alternatively choose an uploaded document in the editor. |
| `taxPointConfirmed`, `taxReviewed`, `reviewReason` | Explicit review facts; a bank date alone does not establish the tax point or tax treatment. |
| `creditReference` | Original invoice reference. Supply the credit-specific accounted-tax/ITC/revenue facts; a credit is not simply a negative sale/purchase. |
| `settlementType`, `settlementReason`, `settlementReviewed` | `unresolved`, `unpaid`, `cash`, `outside_period`, or `noncash`. Unallocated amounts require the appropriate reviewed explanation. |

Boolean fields accept `true`/`false` or `1`/`0`. Empty optional cells are omitted and can leave draft review issues. Required money cannot be blank. The template includes additional explicit special-case/credit fields; use the manual editor and supporting calculations when uncertain about their meaning. Do not mark evidence or eligibility reviewed solely to clear a software blocker.

For bank CSV, create the account first. Use its exact name or ID in `account`, then `date,reference,description,amount,classification,reason,reviewed`. Money in is positive; money out is negative. An unexplained row stays `unresolved`. Excluding a remainder as `personal`, `transfer` or `non_gst` requires a reviewed reason; it does not prove that the corresponding adjustment or tax treatment is eligible.

Limits per file: 10,000 source entries, 20,000 statement rows, 500 attachments with 32 MiB total evidence and 4 MiB per attachment, 16 MiB serialized file, 64 MiB calculated snapshot, 10,000 audit events and 50 frozen approvals. CSV input is limited to 3 MiB; at most 50 historical files are supported. Use verified retained-original references for evidence exceeding the attachment allowance. These are explicit capacity errors rather than silent truncation.

The existing encrypted browser-backup limit is 128 MiB across all books and historical files. Larger combined archives require the existing database/host backup process. A restored current GST file requires an explicit reopen/review before a new approval; frozen historical approvals remain identifiable preparation records.

Portable GST packages also have an explicit 128 MiB download limit. JSON exports preserve the exact snapshot bytes for digest verification; the ZIP includes separate approval metadata and retained-original references as well as available uploaded documents.

The supported automatic calculations cover ordinary 5% GST supplies, explicit zero-rated/exempt/outside-scope treatment, ordinary operating commercial-use rules and meals restrictions. Capital/vehicle/property, prior-period/pre-registration and other special calculations require explicit reviewed figures and eligibility. Do not use the software to infer an unsupported claim.

## Before relying on the client's return

The actual return requires the client's records, registration facts, exact CRA period and reviewed tax treatment. Synthetic test fixtures prove software behavior; they cannot prove that the client's records are complete or a particular claim is eligible. No actual 2025 return can be certified from the information provided so far.

Primary references and calculation rules are linked in [GST_CONTRACT.md](GST_CONTRACT.md).
