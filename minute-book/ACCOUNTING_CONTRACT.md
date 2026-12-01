# OpenTin Accounting implementation contract

Approved 27 October 2026: build the QuickBooks-backed accounting workspace end to end. **Do not execute a real financial transaction.** No customer credentials, production imports, stock changes, payment execution, bank transfers or live posting tests are permitted. Checkpoint 1 remains a separate preserved readiness register.

## Ownership and safe runtime

OpenTin owns the interface, local review drafts, source links and audit history. The client's QuickBooks Online company owns official financial records and reports. Inventory remains the physical stock writer. No second inventory engine is introduced. Missing historic cost, tax detail or accounting classification must be shown as requiring review, never inferred from a gross cash amount or current inventory price.

The shipped runtime always constructs accounting with financialWritesEnabled=false. The connector supports a tested create operation for future explicitly authorized activation, but no UI/config value can activate it in this release. POST /api/accounting/documents/:id/post fails423 before transport or document mutation. Tests use injected synthetic transports only. OAuth token exchange/refresh/revocation are credential operations, not financial transactions; no actual connection is made during construction.

Reuse existing auth database/pool, opaque login, Origin/X-Minute-Book write guards, role checks, audit and encrypted backups. New tables live in the auth namespace: accounting_connection, accounting_oauth_flows, accounting_mappings, accounting_documents. OAuth flows are ephemeral and excluded on restore. Connection secrets must be encrypted with the existing persistent settings key and accounting-specific authenticated context. Token/secret values are never returned to the browser. Restore drops OAuth authority and requires reauthorization; it preserves drafts/mappings and clears external connection state.

Owner/bookkeeper may read accounting and prepare/review drafts. Only owner may change the connection or mappings, approve, or request posting. Other roles are denied even if they can read Minute Book. Workspace switching must expose Accounting from Books and standalone Inventory without a second OpenTin login.

## Connector interface: server/quickbooks.mjs

Export createQuickBooks({database,settingsKey,clientId,clientSecret,environment,publicOrigin,connectionsEnabled=false,financialWritesEnabled=false,transport}). Environment is sandbox by default; production is explicit. All upstream endpoints are fixed Intuit HTTPS addresses; no user-supplied API host. Injected transport is a test seam only. Use bounded body size, redirect rejection, timeouts and sanitized errors. Serialize refresh and persist rotated tokens atomically.

- status() -> {configured,connected,environment,companyName,realmId,lastConnectedAt,needsReconnect,financialWritesEnabled,reason}. Never secrets.
- start(userId) -> {url}; store hashed random nonce tied to that user, expiry and environment. Must be enabled/configured.
- callback({userId,state,code,realmId}) -> status; one-use validated nonce, exact configured redirect, same initiating user. Fixed accounting-only OAuth scope.
- disconnect() -> status; revoke when possible and clear local authorization safely.
- read(entity,id) -> one validated reference from its fixed resource endpoint. Revalidate saved mapping selections directly without scanning an entire reference catalogue.
- query(entity,{start=1,limit=100,from,to}={}) -> {items,hasMore,nextStart}; fixed entity allowlist Account,TaxCode,Vendor,Customer,Item,Purchase,Bill,Invoice,SalesReceipt,RefundReceipt,CreditMemo,JournalEntry. Validate all parameters; paginate explicitly.
- report(name,{from,to,basis='Accrual'}) -> raw bounded Intuit report {Header,Columns,Rows}; allow ProfitAndLoss,BalanceSheet,TrialBalance,CashFlow,GeneralLedger,APAgingSummary,ARAgingSummary. Validate calendar dates/order and at most 186 days per request. Aging aliases use the actual AgedPayables/AgedReceivables resources with report_date and aging_method=Report_Date; Cash/Accrual is not displayed as an aging basis.
- create(entity,payload,requestId) -> {id,entity,record}; fixed financial entity allowlist, stable requestid, guard BEFORE any network access, no redirect-following. No delete, payment execution or stock API.
- reencryptAccountingConnection({encryptedSettings,sourceKey,destinationKey}) if needed; restore should discard tokens instead of restoring old OAuth authority.

Configuration: MINUTE_BOOK_QBO_CLIENT_ID, MINUTE_BOOK_QBO_CLIENT_SECRET, MINUTE_BOOK_QBO_ENVIRONMENT (sandbox|production), MINUTE_BOOK_ACCOUNTING_CONNECTIONS (enabled only after owner supplies details). Callback is exact /api/accounting/oauth/callback at configured origin. Loopback HTTP is permitted only for local development. No SDK dependency is needed for these fixed OAuth/API operations.

## Service interface: server/accounting.mjs

Export initializeAccounting(database) and createAccounting({database,quickbooks,books,audit}), with books={demo,store}. initializeAccounting is idempotent and also used by restore. The service owns drafts, mappings, source snapshots, validation, approval state and posting preview. It does not mutate the existing financial books or Inventory.

- state(workspace) -> {provider:'quickbooks',mode:'review_only',connection,mappings,counts:{draft,ready,posted,attention},financialWritesEnabled:false,limitations:[...],externalUrl:'https://qbo.intuit.com/'}.
- mappings() and saveMappings(body,actor). Fixed keys expenseAccountId,paymentAccountId,salesItemId,customerId,vendorId,taxCodeId,inventoryAccountId,costOfGoodsAccountId. Validate against active references before readiness. Sales items must be Service/NonInventory so QuickBooks never changes stock.
- documents({workspace,page=1,status}) -> {items,page,pageSize,total}; bounded list ordered deterministically.
- saveDocument(body,actor) -> {document}; create/update local review metadata with optimistic revision; kinds expense,bill,invoice,sale,refund,journal. Workspace explicit, CAD only, real dates, bounded descriptions/lines and exact integer cents. Non-journal fields: date,description,partyId,paymentAccountId,taxCodeId,netCents,taxCents; lines optionally reference mapped account/item. Journal lines: accountId,side debit|credit,amountCents,description; total debits must equal credits. Documents are drafts, not official financial entries.
- sources({workspace,from,to,page=1}) -> existing completed operational records with sourceId,type,date,description,amountCents,method,source fingerprint and review warnings. No automatic posting, no date/cost/tax guess.
- prepareSource({workspace,sourceId},actor) -> {document}; dedupe by workspace+sourceId, freeze source snapshot/hash. Imported sources require explicit tax/classification review before approval; receiving-linked spending warns about stock asset versus expense and cannot auto-approve.
- preview(id) -> {document,entity,payload,issues,ready}; pure validation/preparation, no financial write. Recheck source fingerprint, source total, mappings/references, CAD, exact money, date and balanced journal. Missing tax code even for zero tax is a review issue; never label gross-minus-estimate as verified tax.
- approve(id,{revision},actor) -> {document,preview}; freeze ready payload + source/mapping revision. Updates revoke approval. Mutations of posted/uncertain documents are rejected. Posting revalidates frozen payload and uses persisted request identity; safe block when runtime writes disabled.
- post(id,{revision},actor) -> {document}; no transaction can be sent in this release. Synthetic tests can inject an enabled connector to test duplicate/timeout/concurrent behavior, but production controller rejects first regardless.

Public document shape: {id,workspace,kind,status:'draft'|'ready'|'posted'|'attention',revision,date,description,netCents,taxCents,amountCents,partyId,paymentAccountId,taxCodeId,lines,sourceId,sourceSnapshot,issues,externalId,createdAt,updatedAt}. No tokens/credentials in drafts or audit.

## Browser API: server integration owned by lead

GET /api/accounting/state?workspace=demo|store

GET /api/accounting/references?entity=Account|TaxCode|Vendor|Customer|Item&start=1

GET /api/accounting/records?entity=Purchase|Bill|Invoice|SalesReceipt|RefundReceipt|CreditMemo|JournalEntry&start=1&from=...&to=...

GET /api/accounting/reports/:name?from=...&to=...&basis=Cash|Accrual

GET /api/accounting/documents?workspace=...&page=...&status=...

GET /api/accounting/sources?workspace=...&from=...&to=...&page=...

GET /api/accounting/documents/:id/preview

POST /api/accounting/connection/start -> {url}; browser navigates to Intuit using returned allowlisted URL.

GET /api/accounting/oauth/callback -> redirect /#accounting?connection=connected|failed; exact same initiating owner required; never expose provider errors/tokens in URL.

POST /api/accounting/connection/disconnect -> status

POST /api/accounting/mappings -> mappings

POST /api/accounting/documents -> {document}

POST /api/accounting/sources/prepare -> {document}

POST /api/accounting/documents/:id/approve -> {document,preview}

POST /api/accounting/documents/:id/post ->423 in this release, no provider call or draft mutation.

All APIs are authenticated except the normal app login; callback still requires initiating owner session. POSTs use existing exact-origin+X-Minute-Book guards. Reject unknown fields and duplicate/unknown query params. Owner/bookkeeper only; connection/mappings/approval/post owner only. Demo/store local source isolation is explicit; a connected QuickBooks company is shared read-only provider data and is never labelled demo data. No fabricated sample balances are displayed as live records.

## UI and verification

Native responsive #accounting workspace with Overview, Review drafts, Provider records, Reports, Connection/settings tabs. Local draft forms and source preparation; tax/category review; real report tables; empty/loading/error/reconnect states; pagination; clear Preview only/financial posting disabled banner. Native bank matching, tax filing, payroll and official period close are not promised by this API release; explain and link to the client's QuickBooks interface. Show cost-basis gaps instead of invented profit.

Report rendering validates nested rows/columns and explicitly labels partial results above 1,000 rendered rows or eight nesting levels. A malformed report shows an error and retry. Neither bounded rendering nor incomplete data may silently imply a complete report.

Test SQLite and isolated PostgreSQL schema/restore compatibility, encrypted-secret persistence, OAuth state replay/user/environment mismatch, rotation/concurrency, malformed responses, rate limits, unknown fields, source duplication/change, money/tax/journal validation, role/Origin guards and no-write policy. Real browser at320/375/768px and desktop. Use synthetic loopback provider only; real QuickBooks authorization and merchant/accountant acceptance await client-owned connection details.
