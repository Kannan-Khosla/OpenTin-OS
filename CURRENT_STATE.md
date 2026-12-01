# Current handoff

The unified local build contains Minute Book, Inventory, Accounting/GST, Analytics and CRM with shared authentication/navigation and the supplied Pathworks dark theme.

Latest verified UI work: 80 page/viewport checks at 320/768/1024/1440, GST setup at mobile/desktop widths, password visibility/recovery, native expense dialogs, Inventory item creation UI, CRM mobile menu positioning and Escape focus, paper-preview styling and shared sign-out. Visible text contrast checks found no remaining failures in the sampled screens. Physical devices, Safari/Firefox and browser print output were not checked.

Recent suites: Books 533 passed (17 optional/environment cases skipped); Inventory frontend 299 passed; Analytics 314 passed (8 skipped); CRM 158 passed (1 optional PostgreSQL case skipped). Dedicated local PostgreSQL testing separately exercised combined migrations, six isolated schemas, persistence, rollback and closed-connection recovery. These are prior local verification results, not a claim that GitHub CI or a fresh machine has already run every check.

Real payment collection, ERPNext posting, external email/SMS sending and CRM automation execution remain disabled. Live provider correctness, Heroku runtime/SSL behavior and resource/load headroom need later acceptance. The supplied Analytics Dashboard's sales reporting connector remains unimplemented; missing figures stay unavailable. Analytics drafts and CRM templates remain separate tools. No client files, original spreadsheets, receipts, live database or live credentials are included.

The only carried ZIP is the generated WordPress bridge archive, containing PHP source and its README. Golden checkout vectors and CRM snapshots are synthetic developer fixtures, not client records. Runtime keys, each developer's account/password and local data must be created on that developer's machine.

Keep new work in short branches and keep transactions disabled unless explicitly authorized. Use the canonical theme in `minute-book/src/os/PathworksTheme.css`; the build copies it to both server-rendered workspaces.
