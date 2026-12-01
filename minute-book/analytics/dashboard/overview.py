"""The Overview page: which metrics it leads with. Paths only, so it can never disagree with its section."""

OVERVIEW = {
    "tiles": [
        {"label": "Visitors", "metric": "traffic.users"},
        {"label": "Sessions", "metric": "traffic.sessions"},
        {"label": "Orders", "metric": "orders.orders"},
        {"label": "Net sales", "metric": "revenue.net_sales"},
        {"label": "Search clicks", "metric": "seo.clicks"},
        {"label": "Discovered, not indexed", "metric": "seo.discovered_not_indexed"},
        {"label": "Published products", "metric": "products.products_published"},
        {"label": "Email revenue", "metric": "retention.email_revenue"},
    ],
    "trend": "traffic.sessions_trend",
}
