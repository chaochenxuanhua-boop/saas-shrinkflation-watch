# SaaS Price Hike & Shrinkflation Watch

Live Web App: `https://chaochenxuanhua-boop.github.io/saas-shrinkflation-watch/`

Autonomous B2B SaaS pricing, seat-minimum, free-tier cut, and AI credit cap observatory covering **100 SaaS tools** across 5 core categories (`CRM & Sales`, `Email & Marketing`, `PM & Docs`, `Support & Forms`, `DevTools & Automation`), paired with an interactive **12-Month Team Seat & Shrinkflation TCO Calculator** and Wayback Machine verification links.

## Architecture

1. **`pipeline/saas_watch_swarm.py` (Python 3.12 stdlib only — zero external dependencies)**
   - **`PricingHarvester`**: Generates Wayback Machine CDX snapshot URLs (`https://web.archive.org/web/*/<url>`) and probes live pricing pages using `en-US` / `USD` request headers.
   - **`ShrinkflationDiffEngine`**: Strips localized currency-switcher menus (`EUR`, `GBP`, `JPY`, `CAD`), cookie banners, and DOM timestamps to prevent false positives while classifying real structural shifts (`PRICE_HIKE`, `SEAT_MINIMUM_TRAP`, `FREE_TIER_CUT`, `FEATURE_PAYWALLED`, `AI_CREDIT_CAP`).
   - **`FactVerifier`**: Audits 100-product catalog completeness, HTTPS official URLs, Wayback prefixes, alternative cross-references, and neutral procurement phrasing.
   - **`DigestPublisher`**: Emits `site/data/saas_database.json`, `site/data/affiliate_config.json`, `site/api/v1/changes.json`, `site/feed.xml` (Atom 1.0), `site/sitemap.xml`, and `site/data/daily_social_digest.json`.
2. **`site/` (Zero-Dependency Static Web Application)**
   - Instant search and multi-facet filtering across 100 SaaS products and 32+ verified historical shifts.
   - Team Seat & Shrinkflation TCO Calculator modeling seat floors, 5-seat step buckets, and flat-workspace alternatives.
   - Printable A4/Letter Renewal Audit Brief (`window.print()`).

## Local Commands

```bash
# Run pipeline self-verification and rebuild static feeds
python pipeline/saas_watch_swarm.py --self-test --build

# Probe a sample of live vendor pricing URLs with USD headers
python pipeline/saas_watch_swarm.py --build --live-check --sample-size 10

# Run full unit test suite
python -m unittest discover -s tests -v
```

## Public Endpoints

- Web App: `/`
- REST JSON API v1: `/api/v1/changes.json`
- Atom 1.0 Feed: `/feed.xml`
- Sitemap: `/sitemap.xml`
- Daily Distribution Digest: `/data/daily_social_digest.json`
- Alert & Sponsorship Desk: `mailto:chaochenxuanhua@gmail.com`
