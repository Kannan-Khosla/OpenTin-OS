# Current handoff

OpenTin OS combines Minute Book/Ledger, Inventory, Accounting/GST, Analytics and CRM with shared staff access and the Pathworks dark theme. This branch is the local responsive/workflow hardening pass; see [PRODUCT_AUDIT.txt](PRODUCT_AUDIT.txt) for findings, evidence and limits.

Workflow forms in Books and integrated Inventory are inline nonmodal panels with normal page scrolling. Labels, focus restoration, Escape/cancel, draft protection and pending-save navigation locks remain. Browser-level discard warnings protect unsaved work. Standalone Inventory keeps its existing native-dialog compatibility.

Verified: 840 Chromium/Firefox/WebKit browser cases across 320/390/768/1024/1440px, including saved expenses with an injected failure/retry, zero-cash counts, Inventory creation, CRM notes/pipeline, shared sign-in/navigation/logout, inline panels and delayed-save protection. No page-level horizontal overflow or rendering exceptions were found in that matrix. Physical phones, actual Safari, camera/NFC/scanner calibration, print output, assistive technology and load were not certified.

Suites: Books 540 passed/17 skipped; Inventory frontend 302 passed; ordinary Inventory backend 1815 passed/55 skipped; Analytics 317 passed/8 skipped; CRM 158 passed/1 skipped. Separate owned PostgreSQL tests covered ownership, recovery, stock concurrency, native-shaped payment handoff and repeatable public/OS-schema migrations. See the audit for exact subgroup counts and initial failures.

All real provider connections and writes remain disabled. No live payments, ERPNext posting, email/SMS sending, CRM automation execution or deployment occurred. Live provider correctness and operational deployment acceptance remain separate work. The existing Analytics sales reporting connector remains unimplemented; missing metrics stay unavailable. This pass adds no new reporting, taxonomy or accounting feature.

Client files, original spreadsheets/receipts, real exports, local databases and credentials are excluded. The only document assets are the unchanged public CRA template and synthetic developer fixtures. Each developer creates their own local account and retains their local settings key using README.md.
