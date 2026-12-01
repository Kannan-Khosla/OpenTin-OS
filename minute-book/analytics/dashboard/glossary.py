"""Metric glossary: one entry per metric path in the contract.

tests/test_glossary.py fails if a metric exists without an entry here, or an entry
exists for a metric that doesn't. docs/metric-glossary.md is generated from this
file by scripts/export_docs.py, so edit here, not there.
"""
from dataclasses import dataclass


@dataclass(frozen=True)
class MetricDef:
    path: str
    name: str
    unit: str        # count | ratio | cad | words | chars | position | list
    definition: str
    formula: str
    source: str      # where the real value comes from
    caveat: str = ""


SECTION_TITLES = {
    "traffic": "Traffic",
    "seo": "SEO",
    "funnel": "Funnel",
    "revenue": "Revenue",
    "orders": "Orders",
    "customers": "Customers",
    "products": "Products",
    "retention": "Retention (email)",
    "geography": "Geography",
}

GA4 = "GA4 (Google Analytics 4), property 'OpenTin - opentin.ca'"
GSC = "Google Search Console, property https://opentin.ca/"
WOO = "WooCommerce orders and itemized refunds (read-only REST API through the Books backend)"
ESP = "Email service provider reporting (platform not chosen yet)"
PAID = "Processing and Completed orders, plus Refunded orders with a recorded payment date. Flagged WooPayments test orders are excluded; WooPayments sales require production-mode metadata. Pending, failed, cancelled and on-hold orders are excluded. Dates use the order-created cohort in America/Edmonton."

GLOSSARY: list[MetricDef] = [
    # Traffic
    MetricDef("traffic.users", "Users", "count",
              "Distinct visitors in the period.", "GA4 Active users (what GA4's own reports call Users)", GA4,
              "Counts browsers/devices, not people. Ad-blockers and missing consent lower it."),
    MetricDef("traffic.sessions", "Sessions", "count",
              "Visits. A session ends after 30 minutes without activity.", "GA4 Sessions", GA4),
    MetricDef("traffic.engagement_rate", "Engagement rate", "ratio",
              "Share of sessions that were engaged: lasted over 10 seconds, had a key event, or viewed 2+ pages.",
              "engaged sessions / sessions", GA4),
    MetricDef("traffic.sessions_by_channel", "Visitors by channel", "list",
              "Users, sessions and engaged sessions split by where the visit came from.",
              "GA4 Session default channel group (Organic Search, Direct, Referral, Organic Social, Paid Social, Email, Paid Search, Unassigned)",
              GA4, "Channel users overlap (one person can arrive twice), so channel users don't add up to total users. Sessions do."),
    MetricDef("traffic.sessions_trend", "Sessions per day", "list",
              "Sessions for each day in the period, in the reporting time zone (America/Edmonton).", "GA4 Sessions by Date", GA4),
    MetricDef("traffic.sessions_by_device", "Sessions by device", "list",
              "Sessions split into desktop, mobile and tablet.", "GA4 Device category", GA4),
    # SEO
    MetricDef("seo.clicks", "Search clicks", "count",
              "Clicks from Google Search results to opentin.ca.", "sum of daily clicks, web search, last 28 days", GSC),
    MetricDef("seo.impressions", "Search impressions", "count",
              "Times an opentin.ca link was shown in Google results.", "sum of daily impressions, web search, last 28 days", GSC),
    MetricDef("seo.ctr", "Search click-through rate", "ratio",
              "Share of impressions that became a click.", "clicks / impressions", GSC,
              "Undefined (shown as unavailable) when there are no impressions."),
    MetricDef("seo.avg_position", "Average position", "position",
              "Where opentin.ca's best result usually sits in Google. 1 is the top; lower is better.",
              "impression-weighted mean of daily average position", GSC,
              "Rising impressions often worsen the average at first, because the site starts showing for harder queries."),
    MetricDef("seo.top_queries", "Top search queries", "list",
              "Searches that showed opentin.ca, with clicks, impressions and position.", "GSC Queries report", GSC,
              "Google hides rare queries for privacy, so query totals are lower than site totals."),
    MetricDef("seo.indexed_pages", "Indexed pages", "count",
              "Pages Google has stored and can show in results.", "GSC Indexing > Pages > Indexed", GSC),
    MetricDef("seo.discovered_not_indexed", "Discovered, not indexed", "count",
              "URLs Google knows exist but has chosen not to crawl yet. The number to watch fall first.",
              "GSC Indexing > Pages > 'Discovered - currently not indexed'", GSC),
    MetricDef("seo.sitemap_urls", "Sitemap URLs", "count",
              "URLs listed in the XML sitemap Google is given.", "rows in the fetched sitemap_index.xml", "fetch_sitemap.py capture"),
    MetricDef("seo.homepage_crawlable_words", "Homepage words a crawler sees", "words",
              "Words on the homepage without running JavaScript. The content currently sits inside the V2 frame.",
              "visible word count of / in the raw HTML", "snapshot_live.py capture",
              "Healthy pages have hundreds. Server-rendered page content is what moves this."),
    MetricDef("seo.description_words_before", "Product description words (before)", "words",
              "Median words in a live product description before the 2026-09-26 rewrite (the starting point).",
              "median of description word counts across captured product pages", "snapshot_live.py capture",
              "The 'before' snapshot was reconstructed from the 2026-09-24 WooCommerce export."),
    MetricDef("seo.description_words_after", "Product description words (now)", "words",
              "Median words in a live product description in the latest page capture.",
              "median of description word counts across captured product pages", "snapshot_live.py capture"),
    MetricDef("seo.meta_chars_before", "Meta description length (before)", "chars",
              "Median length of product meta descriptions before the 2026-09-26 rewrite. Target: 150-160 characters.",
              "median of meta description character counts", "snapshot_live.py capture"),
    MetricDef("seo.meta_chars_after", "Meta description length (now)", "chars",
              "Median length of product meta descriptions in the latest page capture. Target: 150-160 characters.",
              "median of meta description character counts", "snapshot_live.py capture"),
    MetricDef("seo.product_schema_coverage", "Product schema coverage", "list",
              "Captured live product pages that carry Product structured data (what Google reads for rich results).",
              "pages with Product schema / product pages captured", "snapshot_live.py capture"),
    # Funnel
    MetricDef("funnel.steps.sessions", "Sessions (funnel start)", "count",
              "Every session. Same number as Traffic > Sessions.", "GA4 Sessions", GA4),
    MetricDef("funnel.steps.age_gate_passed", "Passed the age gate", "count",
              "Sessions where the visitor confirmed they are of legal age.", "sessions with an age_gate_passed event", GA4,
              "Needs an age-gate event, which doesn't exist yet."),
    MetricDef("funnel.steps.product_view", "Viewed a product", "count",
              "Sessions that viewed at least one product.", "sessions with a view_item event", GA4,
              "Sent by the GTM4WP container on product pages (verified 2026-09-28). Events inside the V2 frame "
              "(home, bundles) aren't verified."),
    MetricDef("funnel.steps.add_to_cart", "Added to cart", "count",
              "Sessions that added at least one product to the cart.", "sessions with an add_to_cart event", GA4,
              "The tag exists in GTM but hasn't been confirmed to fire yet."),
    MetricDef("funnel.steps.begin_checkout", "Started checkout", "count",
              "Sessions that reached checkout.", "sessions with a begin_checkout event", GA4,
              "The tag exists in GTM but hasn't been confirmed to fire yet."),
    MetricDef("funnel.steps.purchase", "Purchased", "count",
              "Sessions that placed a paid order.", "sessions with a purchase event", GA4,
              "Should match Orders within a few percent; a bigger gap means tracking is losing orders."),
    # Revenue
    MetricDef("revenue.gross_sales", "Gross sales", "cad",
              "Product totals after discounts and before refunds. Excludes tax, shipping and fees.",
              "sum of paid order line totals", WOO, PAID),
    MetricDef("revenue.refunds", "Refunds", "cad",
              "Itemized product refunds for orders created in the selected period, as of the refresh time. Excludes refunded tax, shipping and fees.", "sum of refunded product line totals", WOO,
              "An order-cohort report, not a cash-refund-date report. Amount-only refunds withhold affected financial totals until itemized."),
    MetricDef("revenue.net_sales", "Net sales", "cad",
              "What the store kept from product sales.", "gross sales - refunds", WOO),
    MetricDef("revenue.average_order_value", "Average order value", "cad",
              "Typical order size.", "net sales / paid orders", WOO),
    MetricDef("revenue.revenue_trend", "Net sales per day", "list",
              "Net sales for each day in the period.", "net sales grouped by order date (America/Edmonton)", WOO),
    MetricDef("revenue.revenue_by_channel", "Net sales by channel", "list",
              "Which traffic channel the purchasing visit came from.", "GA4 purchase revenue by session default channel group",
              GA4, "GA4's attribution, not the store's; small differences from WooCommerce totals are normal."),
    # Orders
    MetricDef("orders.orders", "Orders", "count",
              "Paid orders placed in the period.", "count of paid orders", WOO, PAID),
    MetricDef("orders.items_per_order", "Items per order", "count",
              "Average units in a paid order.", "units sold / paid orders", WOO),
    MetricDef("orders.orders_trend", "Orders per day", "list",
              "Paid orders for each day in the period.", "paid orders grouped by order date", WOO),
    # Customers
    MetricDef("customers.customers", "Customers", "count",
              "Distinct customers with a paid order in the period.", "distinct billing customers", WOO,
              "Aggregate counts only; no customer details ever reach the dashboard."),
    MetricDef("customers.new_customers", "New customers", "count",
              "Customers whose first-ever paid order is in the period.", "customers with first order date in period", WOO),
    MetricDef("customers.returning_customers", "Returning customers", "count",
              "Customers in the period who had ordered before it.", "customers - new customers", WOO),
    MetricDef("customers.repeat_purchase_rate", "Repeat purchase rate", "ratio",
              "Share of all customers who have ordered more than once.",
              "customers with 2+ lifetime paid orders / customers with 1+", WOO,
              "Needs a few months of order history to mean anything."),
    # Products
    MetricDef("products.products_total", "Products in catalogue", "count",
              "All products in WooCommerce, published or draft.", "rows in the product export", "WooCommerce product export CSV"),
    MetricDef("products.products_published", "Published products", "count",
              "Products visible on the live store.", "export rows with Published = 1", "WooCommerce product export CSV"),
    MetricDef("products.products_draft", "Draft products", "count",
              "Products saved but not shown on the store.", "export rows with Published = -1", "WooCommerce product export CSV"),
    MetricDef("products.products_in_stock", "Marked in stock", "count",
              "Products whose WooCommerce stock flag says in stock.", "export rows with In stock? = 1",
              "WooCommerce product export CSV", "It's a flag set in WooCommerce, not a physical count."),
    MetricDef("products.products_by_brand", "Products by brand", "list",
              "How many products each brand has in the catalogue.", "export rows grouped by Brands", "WooCommerce product export CSV"),
    MetricDef("products.top_products", "Top products", "list",
              "Top 20 products by product net sales, with units after itemized returns.", "paid order lines grouped by product and variation ID", WOO,
              "Brand is not recorded in the orders API. Manual product lines stay separate. Amount-only refunds withhold this ranking."),
    # Retention
    MetricDef("retention.subscribers", "Email subscribers", "count",
              "Contacts who agreed to marketing email and haven't unsubscribed.", "ESP subscribed contacts", ESP,
              "Consent must be real opt-in (CASL); pre-ticked boxes don't count."),
    MetricDef("retention.emails_sent", "Emails sent", "count",
              "Marketing emails the platform accepted for sending in the period.", "count of sent messages",
              "Resend (email sending platform)", "Test sends and sign-up confirmations are not counted."),
    MetricDef("retention.emails_delivered", "Emails delivered", "count",
              "Sent emails the receiving mail server accepted.", "count of delivered events", "Resend"),
    MetricDef("retention.emails_clicked", "Emails clicked", "count",
              "Delivered emails where someone clicked a link.", "count of emails with a click event", "Resend",
              "Click rate (clicked / delivered) is held back under 50 delivered: one click in five emails is not a 20% rate."),
    MetricDef("retention.emails_bounced", "Bounces", "count",
              "Emails the receiving server rejected (bad or full address).", "count of bounce events", "Resend",
              "Lower is better; a high rate hurts the domain's sending reputation."),
    MetricDef("retention.emails_complained", "Spam complaints", "count",
              "Recipients who marked an email as spam.", "count of complaint events", "Resend",
              "Lower is better; keep it well under 0.1% of delivered."),
    MetricDef("retention.emails_unsubscribed", "Unsubscribes", "count",
              "Recipients who opted out in the period.", "count of unsubscribe events", "Resend",
              "Lower is better. Opens aren't reported at all: mail apps open emails by themselves, so judge by clicks."),
    MetricDef("retention.email_flows", "Email flows and campaigns", "list",
              "Each automated flow (welcome, abandoned cart, post-purchase, win-back) and campaign, with results.",
              "per email: sent, opens, clicks, orders, revenue; open rate = opens / sent; click rate = clicks / sent",
              ESP, "Apple Mail pre-loads images, which inflates opens; trust clicks and orders more."),
    MetricDef("retention.email_revenue", "Email revenue", "cad",
              "Net sales the email platform attributes to its emails.", "sum of flow and campaign revenue", ESP,
              "Uses the platform's own attribution window, so it overlaps other channels."),
    MetricDef("retention.email_revenue_share", "Email share of sales", "ratio",
              "How much of the store's net sales email is credited with.", "email revenue / net sales", ESP),
    # Geography
    MetricDef("geography.sessions_by_region", "Sessions by region", "list",
              "Where visits come from, by province or state.", "GA4 Region", GA4,
              "Based on IP address; VPNs and mobile networks blur it."),
    MetricDef("geography.orders_by_province", "Orders by province", "list",
              "Paid orders grouped by billing province.", "paid orders grouped by billing province", WOO,
              "Counts per province only; no addresses reach the dashboard."),
]

BY_PATH = {d.path: d for d in GLOSSARY}

# Metrics where a fall is good news (used to colour period-over-period changes).
DOWN_IS_BETTER = {
    "seo.avg_position", "seo.discovered_not_indexed", "revenue.refunds",
    "retention.emails_bounced", "retention.emails_complained", "retention.emails_unsubscribed",
}

EMAIL_RATE_MIN_DELIVERED = 50   # below this many delivered emails, rates are held back


def section_of(path: str) -> str:
    return path.split(".", 1)[0]
