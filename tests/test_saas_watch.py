"""Unit test suite for Venture 07: SaaS Price Hike & Shrinkflation Watch."""

from __future__ import annotations

import json
import re
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
VENTURE_ROOT = TESTS_DIR.parent
if str(VENTURE_ROOT) not in sys.path:
    sys.path.insert(0, str(VENTURE_ROOT))

from pipeline.catalog_seed import (  # noqa: E402
    AFFILIATE_PARTNER_SEED,
    CANONICAL_CATEGORIES,
    HISTORICAL_CHANGES,
    SAAS_CATALOG_SEED,
    VALID_CHANGE_TYPES,
)
from pipeline.saas_watch_swarm import (  # noqa: E402
    DigestPublisher,
    FactVerifier,
    PricingHarvester,
    ShrinkflationDiffEngine,
    main as cli_main,
)

SKIP_WALK_DIRS = {".git", "__pycache__", "node_modules", ".venv", "venv"}
TEXT_SUFFIXES = {".py", ".html", ".css", ".js", ".json", ".xml", ".yml", ".yaml", ".md"}
FORBIDDEN_MARKERS = ("TO" + "DO", "FIX" + "ME", "\u7701\u7565")


def iter_clean_text_files(root: Path):
    """Yields text files under root while strictly skipping .git/, __pycache__/, node_modules/."""
    for path in sorted(root.rglob("*")):
        if any(part in SKIP_WALK_DIRS for part in path.parts):
            continue
        if not path.is_file():
            continue
        if path.suffix.lower() not in TEXT_SUFFIXES:
            continue
        yield path


class TestSaaSWatchPipeline(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        rc = cli_main(["--self-test", "--build"])
        if rc != 0:
            raise RuntimeError(f"CLI --self-test --build failed with exit code {rc}")

    def test_catalog_has_100_real_products_across_five_categories(self) -> None:
        self.assertEqual(len(SAAS_CATALOG_SEED), 100)
        slugs = [p["slug"] for p in SAAS_CATALOG_SEED]
        self.assertEqual(len(set(slugs)), 100)

        by_cat = {c: 0 for c in CANONICAL_CATEGORIES}
        for prod in SAAS_CATALOG_SEED:
            self.assertIn(prod["category"], CANONICAL_CATEGORIES)
            by_cat[prod["category"]] += 1
            self.assertTrue(prod["pricing_url"].startswith("https://"))
            self.assertTrue(prod["changelog_url"].startswith("https://"))
            self.assertNotIn(".example", prod["pricing_url"])
            wb = PricingHarvester.build_wayback_url(prod["pricing_url"])
            self.assertTrue(wb.startswith("https://web.archive.org/web/*/https://"))

        for cat, count in by_cat.items():
            self.assertEqual(count, 20, f"Expected 20 products in {cat}, got {count}")

    def test_historical_archive_has_at_least_30_factual_events(self) -> None:
        self.assertGreaterEqual(len(HISTORICAL_CHANGES), 30)
        seen_types = {c["change_type"] for c in HISTORICAL_CHANGES}
        self.assertEqual(seen_types, set(VALID_CHANGE_TYPES))

        harvester = PricingHarvester()
        verifier = FactVerifier()
        products = harvester.enrich_catalog(SAAS_CATALOG_SEED, {})
        changes = DigestPublisher.enrich_changes(HISTORICAL_CHANGES, {p["slug"]: p for p in products})
        errors = verifier.verify_all(products, changes, AFFILIATE_PARTNER_SEED)
        self.assertEqual(errors, [])

    def test_shrinkflation_diff_engine_ignores_fx_and_whitespace_noise(self) -> None:
        engine = ShrinkflationDiffEngine()
        snap_a = """
        <html><head><script>window.__NONCE='98af12';</script></head>
        <body>
          <div>Team Plan: $29 / month</div>
          <div class="fx-menu">EUR 27 | GBP 23 | ¥4,300 | CA$ 39</div>
          <footer>Accept all cookies. Last rendered: 2026-11-25T01:02:03Z</footer>
        </body></html>
        """
        snap_b = """
        <html><body>
          <section>   Team Plan:   $29/mo </section>
          <aside>Currency: EUR | €28.50/mo | £24/mo | A$44</aside>
          <footer>Manage cookie preferences</footer>
        </body></html>
        """
        self.assertIsNone(engine.classify_diff(snap_a, snap_b, slug="noise-test"))

    def test_shrinkflation_diff_engine_catches_all_five_shift_classes(self) -> None:
        engine = ShrinkflationDiffEngine()

        # 1. SEAT_MINIMUM_TRAP
        res_seat = engine.classify_diff(
            "Pro Plan $12/user/mo. Starts at 1 user.",
            "Pro Plan $12/user/mo. Minimum 3 seats required.",
            slug="seat-test",
        )
        self.assertIsNotNone(res_seat)
        self.assertEqual(res_seat["change_type"], "SEAT_MINIMUM_TRAP")
        self.assertEqual(res_seat["after_value"], 3)

        # 2. PRICE_HIKE
        res_hike = engine.classify_diff(
            "Standard $12/mo, Business $18/mo",
            "Standard $14/mo, Business $22/mo",
            slug="hike-test",
        )
        self.assertIsNotNone(res_hike)
        self.assertEqual(res_hike["change_type"], "PRICE_HIKE")

        # 3. FREE_TIER_CUT
        res_free = engine.classify_diff(
            "Free plan up to 10 collaborators. Standard $10/mo.",
            "Free plan capped at 3 collaborators. Standard $10/mo.",
            slug="free-test",
        )
        self.assertIsNotNone(res_free)
        self.assertEqual(res_free["change_type"], "FREE_TIER_CUT")

        # 4. AI_CREDIT_CAP
        res_ai = engine.classify_diff(
            "Plus $20/mo with unlimited AI included at no extra cost.",
            "Plus $20/mo with $0.99 per AI resolution metered monthly.",
            slug="ai-test",
        )
        self.assertIsNotNone(res_ai)
        self.assertEqual(res_ai["change_type"], "AI_CREDIT_CAP")

        # 5. FEATURE_PAYWALLED
        res_pw = engine.classify_diff(
            "Team $25/mo includes Webhooks and SAML.",
            "Team $25/mo. Webhooks moved to Enterprise.",
            slug="pw-test",
        )
        self.assertIsNotNone(res_pw)
        self.assertEqual(res_pw["change_type"], "FEATURE_PAYWALLED")

    def test_tco_calculator_seat_buckets_and_flat_workspaces(self) -> None:
        by_slug = {p["slug"]: p for p in SAAS_CATALOG_SEED}

        # monday.com: 6 active users must bill for 10-seat bucket ($12 * 10 * 12 = $1,440/yr)
        monday_tco = ShrinkflationDiffEngine.calculate_annual_tco(by_slug["monday-work"], 6, "annual")
        self.assertEqual(monday_tco["billed_seats"], 10)
        self.assertEqual(monday_tco["seat_waste"], 4)
        self.assertAlmostEqual(monday_tco["annual_tco_usd"], 1440.0)

        # Canva Teams: 2 active users must bill for 3-seat minimum ($10 * 3 * 12 = $360/yr)
        canva_tco = ShrinkflationDiffEngine.calculate_annual_tco(by_slug["canva-teams"], 2, "annual")
        self.assertEqual(canva_tco["billed_seats"], 3)
        self.assertAlmostEqual(canva_tco["annual_tco_usd"], 360.0)

        # Cloudflare Workers: flat $5/mo ($60/yr) regardless of 25 developers
        cf_tco = ShrinkflationDiffEngine.calculate_annual_tco(by_slug["cloudflare-workers"], 25, "annual")
        self.assertAlmostEqual(cf_tco["annual_tco_usd"], 60.0)

    def test_generated_json_and_xml_artifacts_are_valid(self) -> None:
        site_dir = VENTURE_ROOT / "site"
        db_path = site_dir / "data" / "saas_database.json"
        aff_path = site_dir / "data" / "affiliate_config.json"
        api_path = site_dir / "api" / "v1" / "changes.json"
        digest_path = site_dir / "data" / "daily_social_digest.json"
        feed_path = site_dir / "feed.xml"
        sitemap_path = site_dir / "sitemap.xml"

        for p in (db_path, aff_path, api_path, digest_path, feed_path, sitemap_path):
            self.assertTrue(p.exists(), f"Missing build artifact: {p}")

        db = json.loads(db_path.read_text(encoding="utf-8"))
        self.assertEqual(len(db["products"]), 100)
        self.assertGreaterEqual(len(db["changes"]), 30)

        aff = json.loads(aff_path.read_text(encoding="utf-8"))
        self.assertEqual(aff["alert_desk_email"], "chaochenxuanhua@gmail.com")
        self.assertIn("nofollow sponsored", aff["default_rel"])

        api = json.loads(api_path.read_text(encoding="utf-8"))
        self.assertEqual(api["api_version"], "v1")
        self.assertGreaterEqual(api["total_changes"], 30)

        digest = json.loads(digest_path.read_text(encoding="utf-8"))
        self.assertIn("show_hn_post", digest)
        self.assertIn("bluesky_posts", digest)
        self.assertIn("youtube_shorts_15s_scripts", digest)

        feed_root = ET.fromstring(feed_path.read_text(encoding="utf-8"))
        self.assertTrue(feed_root.tag.endswith("feed"))
        entries = feed_root.findall("{http://www.w3.org/2005/Atom}entry")
        self.assertGreaterEqual(len(entries), 25)

        sitemap_root = ET.fromstring(sitemap_path.read_text(encoding="utf-8"))
        self.assertTrue(sitemap_root.tag.endswith("urlset"))
        sitemap_urls = sitemap_root.findall("{http://www.sitemaps.org/schemas/sitemap/0.9}url")
        self.assertGreaterEqual(len(sitemap_urls), 101)

    def test_programmatic_seo_100_tool_pages_and_crawl_links(self) -> None:
        tools_dir = VENTURE_ROOT / "site" / "tools"
        self.assertTrue(tools_dir.is_dir(), "Missing site/tools directory")
        tool_files = sorted(tools_dir.glob("*.html"))
        self.assertGreaterEqual(len(tool_files), 100)
        self.assertEqual(len(tool_files), 100)

        index_html = (VENTURE_ROOT / "site" / "index.html").read_text(encoding="utf-8")
        app_js = (VENTURE_ROOT / "site" / "app.js").read_text(encoding="utf-8")
        self.assertIn("params.get('tool')", app_js)

        for prod in SAAS_CATALOG_SEED:
            slug = prod["slug"]
            self.assertIn(f'href="tools/{slug}.html"', index_html)
            page_path = tools_dir / f"{slug}.html"
            self.assertTrue(page_path.exists(), f"Missing tool profile page: {page_path}")
            page_html = page_path.read_text(encoding="utf-8")

            self.assertIn("G-F0ZLS15LNQ", page_html)
            self.assertIn("cta_engagement", page_html)
            self.assertIn(
                f'rel="canonical" href="https://chaochenxuanhua-boop.github.io/saas-shrinkflation-watch/tools/{slug}.html"',
                page_html,
            )
            self.assertIn(f'href="../index.html?tool={slug}"', page_html)
            self.assertIn("5 Seats / Yr", page_html)
            self.assertIn("10 Seats / Yr", page_html)
            self.assertIn("25 Seats / Yr", page_html)
            self.assertIn("50 Seats / Yr", page_html)
            self.assertIn("https://web.archive.org/web/*/", page_html)
            self.assertIn('rel="nofollow sponsored noopener"', page_html)

            h1_match = re.search(r"<h1[^>]*>(.*?)</h1>", page_html, flags=re.DOTALL)
            self.assertIsNotNone(h1_match, f"Missing <h1> in {slug}.html")
            h1_clean = re.sub(r"&amp;", "&", re.sub(r"<[^>]+>", "", h1_match.group(1))).strip()
            self.assertLessEqual(
                len(h1_clean.split()), 7, f"{slug}.html h1 exceeds 7 words: '{h1_clean}'"
            )

            ld_match = re.search(
                r'<script type="application/ld\+json">\s*([\s\S]*?)\s*</script>',
                page_html,
            )
            self.assertIsNotNone(ld_match, f"Missing FAQPage JSON-LD in {slug}.html")
            ld_data = json.loads(ld_match.group(1))
            self.assertEqual(ld_data["@type"], "FAQPage")
            self.assertEqual(len(ld_data["mainEntity"]), 3)

    def test_frontend_and_workflow_contracts(self) -> None:
        html_text = (VENTURE_ROOT / "site" / "index.html").read_text(encoding="utf-8")
        self.assertIn("G-F0ZLS15LNQ", html_text)
        self.assertIn("cta_engagement", html_text)
        self.assertIn("mailto:chaochenxuanhua@gmail.com", html_text)

        h1_match = re.search(r"<h1[^>]*>(.*?)</h1>", html_text, flags=re.DOTALL)
        self.assertIsNotNone(h1_match)
        h1_clean = re.sub(r"&amp;", "&", re.sub(r"<[^>]+>", "", h1_match.group(1))).strip()
        self.assertLessEqual(len(h1_clean.split()), 7, f"h1 exceeds 7 words: '{h1_clean}'")

        workflow_text = (VENTURE_ROOT / ".github" / "workflows" / "deploy.yml").read_text(encoding="utf-8")
        self.assertIn("17 6 * * *", workflow_text)
        self.assertIn("github.event.inputs.live_check", workflow_text)
        # Ensure zero bare `inputs.live_check` expressions
        bare_inputs = re.findall(r"(?<!github\.event\.)\binputs\.live_check\b", workflow_text)
        self.assertEqual(bare_inputs, [], "Found bare inputs.live_check in deploy.yml!")

    def test_zero_forbidden_markers_and_binary_git_safety(self) -> None:
        scanned = 0
        for fpath in iter_clean_text_files(VENTURE_ROOT):
            text = fpath.read_text(encoding="utf-8")
            scanned += 1
            for marker in FORBIDDEN_MARKERS:
                self.assertNotIn(marker, text, f"Forbidden marker '{marker}' in {fpath}")
        self.assertGreaterEqual(scanned, 10)

        # Verify iter_clean_text_files safely ignores binary .git/index in standalone CI repos
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            git_dir = tmp_root / ".git"
            git_dir.mkdir()
            (git_dir / "index").write_bytes(b"\x00\xff\xfeDIRC\x80\x99")
            (tmp_root / "README.md").write_text("Clean standalone checkout\n", encoding="utf-8")
            walked = list(iter_clean_text_files(tmp_root))
            self.assertEqual(len(walked), 1)
            self.assertEqual(walked[0].name, "README.md")


if __name__ == "__main__":
    unittest.main()
