# Product

<!-- impeccable:product-schema 1 -->

Written 2026-10-15 from Abdullah's brief in chat (Task 4, plus "make it better than the Pongo suite"). Lines marked *(inferred)* were not confirmed in an interview; Abdullah asked to proceed without more questions.

## Platform

web

## Users
- **Abdullah** (Pathworks intern, owns this project and approves every outward action): runs it on their laptop, demos it to Pathworks, uses it to plan and send OpenTin's email.
- **Pathworks (Richard, Kannan)** watch it in demos and reviews *(inferred: audience for the demo, not daily users)*.
- **OpenTin** (the client, a Canadian online store for nicotine pouches) is the eventual reader of the reporting side *(inferred)*.

## Product Purpose
One private place to see how opentin.ca is doing (visitors, search, the shop funnel, products, email) and to plan, check and send OpenTin's marketing email through Resend. Success: every number is real or says why it isn't, and an email can go from draft to approved send without leaving the app.

## Positioning
Beats the Pongo Marketing Suite on the points a neighbour can't copy truthfully: every number carries its source, method and date; missing numbers explain themselves instead of showing zero; every email carries the anti-spam (CASL) footer and passes structural checks before it can be approved; product blocks come from OpenTin's own catalogue; email clicks are joined to GA4 visits through UTM tags.

## Operating Context
- Runs locally at 127.0.0.1:8050 from PyCharm (Run) or `start-dashboard.bat`; no hosting yet.
- Live sources: GA4 Data API, Search Console API (read-only service account), Resend API (full-access key in a Windows user variable). File sources: catalogue export, page snapshots, sitemap capture, milestones CSV.
- Short evening sessions; demos happen from the laptop screen *(inferred)*.

## Capabilities and Constraints
- Reporting reads only. Email work saves drafts locally and in Resend; test sends go only to Resend's test inbox (`@resend.dev`); a real send or enabling an automation needs Abdullah to click Approve and type SEND.
- The sending domain `updates.opentin.ca` is not verified until its 3 DNS records are added at SiteGround (an access gap, not an approval gap).
- Payments are in test mode: store numbers (sales, orders, customers) are unavailable until real orders exist.
- No synthetic numbers on screen. Fixtures exist only for tests.
- Server-rendered Flask + Jinja, one CSS file, a small vanilla JS file, no build step, no external network assets.

## Brand Commitments
- OpenTin's site colours: ink `#07111f`, blue `#2f43f5`; Inter where installed.
- Copy nothing from Pongo (branding, figures, data, code); patterns only.
- Plain language; define jargon inline.

## Evidence on Hand
- Real data: GA4 (44 active users, 62 sessions, Sep 17 to Oct 14), Search Console (5 clicks, 80 impressions), catalogue (190 products), page snapshots, milestones through 2026-10-08.
- Absent: real orders, email sends, contacts, OpenTin's postal address (needed in the email footer for CASL). Never fabricate these.

## Product Principles
1. Real or explained: a number is either sourced and dated or replaced by why it's missing and how to fix it.
2. Nothing leaves without a person: drafts are free, sends are gated.
3. The legal minimum is built in: sender identity, postal address and unsubscribe are added to every email, not remembered. (No wording checker and no fixed nicotine/age lines: Abdullah removed them on 2026-10-15.)
4. OpenTin first: products, language and checks are this store's, not a generic template.

## Accessibility & Inclusion
WCAG 2.2 AA contrast, full keyboard use (charts and tooltips included), light and dark themes, works at 375 px.
