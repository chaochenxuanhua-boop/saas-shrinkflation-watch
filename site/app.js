(function () {
  'use strict';

  var FLAT_WORKSPACE_SLUGS = {
    'cloudflare-workers': true,
    'supabase': true,
    'tally-forms': true,
    'fillout': true,
    'resend': true,
    'postmark': true,
    'sendgrid': true,
    'loops-so': true,
    'n8n-cloud': true,
    'make-com': true,
    'sentry': true,
    'planetscale': true,
    'clay-com': true,
    'gorgias': true,
    'instantly-ai': true,
    'beehiiv': true,
    'kit-convertkit': true,
    'mailchimp': true,
    'klaviyo': true,
    'customer-io': true
  };

  var state = {
    db: null,
    affiliate: null,
    productsBySlug: {},
    changesBySlug: {},
    calcSlug: 'figma',
    calcSeats: 6,
    calcCycle: 'annual',
    searchQuery: '',
    categoryFilter: 'ALL',
    changeTypeFilter: 'ALL',
    seatMinOnly: false,
    viewMode: 'products',
    expandedSlugs: {}
  };

  function escapeHtml(raw) {
    return String(raw == null ? '' : raw)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatUsd(val) {
    var num = Number(val) || 0;
    var sign = num < 0 ? '-' : '';
    var abs = Math.abs(num);
    var rounded = Math.round(abs * 100) / 100;
    var hasCents = Math.abs(rounded - Math.round(rounded)) > 0.001;
    return sign + '$' + rounded.toLocaleString('en-US', {
      minimumFractionDigits: hasCents ? 2 : 0,
      maximumFractionDigits: hasCents ? 2 : 0
    });
  }

  function calculateBilledSeats(slug, requestedSeats, minSeats) {
    var seats = Math.max(1, parseInt(requestedSeats, 10) || 1);
    var effective = Math.max(seats, parseInt(minSeats, 10) || 1);
    if (slug === 'monday-work') {
      if (effective <= 3) return 3;
      if (effective <= 5) return 5;
      return Math.ceil(effective / 5) * 5;
    }
    if (slug === 'asana') {
      if (effective <= 2) return 2;
      if (effective <= 5) return effective;
      return Math.ceil(effective / 5) * 5;
    }
    return effective;
  }

  function calculateAnnualTco(product, teamSeats, billingCycle) {
    var slug = product.slug;
    var seats = Math.max(1, parseInt(teamSeats, 10) || 1);
    var isMonthly = billingCycle === 'monthly';
    var unitRate = isMonthly ? Number(product.monthly_seat_usd) : Number(product.annual_seat_usd);
    var priorRate = Number(product.prior_annual_seat_usd);

    if (slug === 'posthog') {
      return {
        requestedSeats: seats,
        billedSeats: seats,
        seatWaste: 0,
        monthlySpend: 0,
        annualTco: 0,
        priorAnnualTco: 0,
        renewalShock: 0,
        billingMode: 'usage_free_tier'
      };
    }

    if (slug === 'crisp-chat') {
      var crispMo = seats <= 4 ? 95 : (295 + Math.max(0, seats - 20) * 10);
      var crispYr = Math.round(crispMo * 12 * 100) / 100;
      return {
        requestedSeats: seats,
        billedSeats: seats,
        seatWaste: 0,
        monthlySpend: crispMo,
        annualTco: crispYr,
        priorAnnualTco: crispYr,
        renewalShock: 0,
        billingMode: 'flat_workspace'
      };
    }

    if (slug === 'basecamp') {
      var perUser = seats * 15;
      var cap = isMonthly ? 349 : 299;
      var bcMo = Math.min(perUser, cap);
      var bcYr = Math.round(bcMo * 12 * 100) / 100;
      return {
        requestedSeats: seats,
        billedSeats: seats,
        seatWaste: 0,
        monthlySpend: bcMo,
        annualTco: bcYr,
        priorAnnualTco: bcYr,
        renewalShock: 0,
        billingMode: 'capped_workspace'
      };
    }

    if (FLAT_WORKSPACE_SLUGS[slug]) {
      var flatMo = Math.round(unitRate * 100) / 100;
      var flatYr = Math.round(flatMo * 12 * 100) / 100;
      var flatPriorYr = Math.round(priorRate * 12 * 100) / 100;
      return {
        requestedSeats: seats,
        billedSeats: seats,
        seatWaste: 0,
        monthlySpend: flatMo,
        annualTco: flatYr,
        priorAnnualTco: flatPriorYr,
        renewalShock: Math.round((flatYr - flatPriorYr) * 100) / 100,
        billingMode: 'flat_workspace'
      };
    }

    var billed = calculateBilledSeats(slug, seats, product.min_seats);
    var moSpend = Math.round(billed * unitRate * 100) / 100;
    var yrTco = Math.round(moSpend * 12 * 100) / 100;
    var priorYr = Math.round(seats * priorRate * 12 * 100) / 100;

    return {
      requestedSeats: seats,
      billedSeats: billed,
      seatWaste: Math.max(0, billed - seats),
      monthlySpend: moSpend,
      annualTco: yrTco,
      priorAnnualTco: priorYr,
      renewalShock: Math.round((yrTco - priorYr) * 100) / 100,
      billingMode: 'per_seat'
    };
  }

  function badgeClassForType(changeType) {
    if (changeType === 'PRICE_HIKE') return 'badge badge-hike';
    if (changeType === 'SEAT_MINIMUM_TRAP') return 'badge badge-seat';
    if (changeType === 'FREE_TIER_CUT') return 'badge badge-free';
    if (changeType === 'FEATURE_PAYWALLED') return 'badge badge-paywall';
    if (changeType === 'AI_CREDIT_CAP') return 'badge badge-ai';
    return 'badge badge-baseline';
  }

  function populateSelectControls() {
    var prodSelect = document.getElementById('calc-product-select');
    var catFilter = document.getElementById('category-filter');
    if (!prodSelect || !catFilter || !state.db) return;

    var categories = state.db.categories || [];
    var catCounts = {};
    categories.forEach(function (c) { catCounts[c] = 0; });
    state.db.products.forEach(function (p) {
      catCounts[p.category] = (catCounts[p.category] || 0) + 1;
    });

    var catOptionsHtml = '<option value="ALL">All 5 Categories (' + state.db.products.length + ')</option>';
    categories.forEach(function (cat) {
      catOptionsHtml += '<option value="' + escapeHtml(cat) + '">' + escapeHtml(cat) + ' (' + (catCounts[cat] || 0) + ')</option>';
    });
    catFilter.innerHTML = catOptionsHtml;
    catFilter.value = state.categoryFilter;

    var groupedHtml = '';
    categories.forEach(function (cat) {
      groupedHtml += '<optgroup label="' + escapeHtml(cat) + '">';
      var prodsInCat = state.db.products
        .filter(function (p) { return p.category === cat; })
        .sort(function (a, b) { return a.name.localeCompare(b.name); });
      prodsInCat.forEach(function (p) {
        var suffix = p.min_seats > 1 ? ' (Min ' + p.min_seats + ' seats)' : '';
        groupedHtml += '<option value="' + escapeHtml(p.slug) + '">' +
          escapeHtml(p.name) + ' — ' + formatUsd(p.annual_seat_usd) + '/mo' + escapeHtml(suffix) +
          '</option>';
      });
      groupedHtml += '</optgroup>';
    });
    prodSelect.innerHTML = groupedHtml;
    if (state.productsBySlug[state.calcSlug]) {
      prodSelect.value = state.calcSlug;
    }
  }

  function renderCalculator() {
    var prod = state.productsBySlug[state.calcSlug];
    if (!prod) return;

    var inc = calculateAnnualTco(prod, state.calcSeats, state.calcCycle);
    var annualEl = document.getElementById('metric-annual-tco');
    var tierEl = document.getElementById('metric-tier-detail');
    var billedEl = document.getElementById('metric-billed-seats');
    var seatNoteEl = document.getElementById('metric-seat-note');
    var deltaEl = document.getElementById('metric-renewal-delta');
    var aiEl = document.getElementById('metric-ai-policy');
    var trapBanner = document.getElementById('seat-trap-banner');
    var altRowsEl = document.getElementById('alt-matrix-rows');
    var wbBtn = document.getElementById('btn-incumbent-wayback');
    var profBtn = document.getElementById('btn-incumbent-profile');
    var watchBtn = document.getElementById('btn-watch-stack');
    var printTs = document.getElementById('print-timestamp');

    annualEl.textContent = formatUsd(inc.annualTco) + '/yr';
    var rateUsed = state.calcCycle === 'monthly' ? prod.monthly_seat_usd : prod.annual_seat_usd;
    var modeLabel = inc.billingMode === 'flat_workspace'
      ? 'Flat workspace tier (' + formatUsd(inc.monthlySpend) + '/mo)'
      : inc.billingMode === 'capped_workspace'
        ? 'Capped workspace (' + formatUsd(inc.monthlySpend) + '/mo)'
        : inc.billingMode === 'usage_free_tier'
          ? 'Generous monthly free tier ($0 seat floor)'
          : prod.primary_tier + ' @ ' + formatUsd(rateUsed) + '/seat/mo (' + state.calcCycle + ')';
    tierEl.textContent = modeLabel;

    billedEl.textContent = inc.billedSeats + ' billed / ' + inc.requestedSeats + ' active';
    if (inc.seatWaste > 0) {
      seatNoteEl.textContent = 'Paying for ' + inc.seatWaste + ' unused mandatory seat(s)';
      trapBanner.hidden = false;
      trapBanner.textContent = 'Seat-Minimum / Bucket Alert: ' + prod.name +
        ' bills your ' + inc.requestedSeats + '-person team for ' + inc.billedSeats +
        ' seats (' + formatUsd(inc.seatWaste * rateUsed * 12) + '/yr in unused seat overhead).';
    } else if (inc.billingMode !== 'per_seat') {
      seatNoteEl.textContent = 'Workspace-level pricing (no per-seat multiplier)';
      trapBanner.hidden = true;
    } else {
      seatNoteEl.textContent = prod.min_seats > 1
        ? 'Enforces ' + prod.min_seats + '-seat floor on small teams'
        : '1-seat linear scaling';
      trapBanner.hidden = true;
    }

    if (inc.renewalShock > 0) {
      deltaEl.textContent = '+' + formatUsd(inc.renewalShock) + '/yr';
      deltaEl.className = 'metric-value is-shock';
    } else {
      deltaEl.textContent = '$0 list jump';
      deltaEl.className = 'metric-value';
    }
    aiEl.textContent = prod.ai_credit_policy;

    if (wbBtn) {
      wbBtn.href = prod.wayback_url;
    }
    if (profBtn) {
      profBtn.href = 'tools/' + encodeURIComponent(prod.slug) + '.html';
    }

    var partnersMap = (state.affiliate && state.affiliate.partners) ? state.affiliate.partners : {};
    var relAttr = (state.affiliate && state.affiliate.default_rel)
      ? state.affiliate.default_rel
      : 'nofollow sponsored noopener';

    var altHtml = '';
    var altNamesForMail = [];
    (prod.alternatives || []).forEach(function (altSlug) {
      var altProd = state.productsBySlug[altSlug];
      if (!altProd) return;
      var altTco = calculateAnnualTco(altProd, state.calcSeats, state.calcCycle);
      var savings = Math.round((inc.annualTco - altTco.annualTco) * 100) / 100;
      var partnerConf = partnersMap[altSlug] || null;
      var targetUrl = (partnerConf && partnerConf.affiliate_url) ? partnerConf.affiliate_url : altProd.pricing_url;
      var pitch = (partnerConf && partnerConf.switch_pitch) ? partnerConf.switch_pitch : altProd.pricing_model_note;
      altNamesForMail.push(altProd.name + ' (' + formatUsd(altTco.annualTco) + '/yr)');

      var savingsBadgeHtml = savings > 0
        ? '<span class="savings-pill is-positive">Save ' + formatUsd(savings) + '/yr</span>'
        : '<span class="savings-pill is-neutral">' + formatUsd(altTco.annualTco) + '/yr</span>';

      altHtml += '<div class="alt-row">' +
        '<div>' +
          '<div class="alt-name-line">' +
            '<span class="alt-name">' + escapeHtml(altProd.name) + '</span>' +
            '<span class="disclosure-tag">Disclosure</span>' +
          '</div>' +
          '<div class="alt-pitch">' + escapeHtml(pitch) + '</div>' +
        '</div>' +
        '<div class="alt-tco">' + formatUsd(altTco.annualTco) + '/yr<div class="prod-vendor">' + escapeHtml(altProd.primary_tier) + '</div></div>' +
        '<div>' + savingsBadgeHtml + '</div>' +
        '<div><a href="' + escapeHtml(targetUrl) + '" target="_blank" rel="' + escapeHtml(relAttr) + '" class="btn-outline" id="alt-cta-' + escapeHtml(altSlug) + '">Compare Official Pricing</a></div>' +
      '</div>';
    });
    altRowsEl.innerHTML = altHtml;

    if (watchBtn) {
      var mailSubject = encodeURIComponent('Price-Hike Alert Watch: ' + prod.name + ' (' + state.calcSeats + ' seats)');
      var mailBody = encodeURIComponent(
        'Please alert our team on pricing or tier changes for:\n' +
        '- Incumbent SaaS: ' + prod.name + ' (' + prod.primary_tier + ')\n' +
        '- Team Seats: ' + state.calcSeats + ' active (' + inc.billedSeats + ' billed)\n' +
        '- Billing Cycle: ' + state.calcCycle + '\n' +
        '- Estimated 12-Month TCO: ' + formatUsd(inc.annualTco) + '/yr\n' +
        '- Benchmarked Alternatives: ' + altNamesForMail.join(', ') + '\n'
      );
      watchBtn.href = 'mailto:chaochenxuanhua@gmail.com?subject=' + mailSubject + '&body=' + mailBody;
    }

    if (printTs) {
      printTs.textContent = 'Incumbent: ' + prod.name + ' | Seats: ' + state.calcSeats +
        ' | Cycle: ' + state.calcCycle.toUpperCase() + ' | Generated: ' + new Date().toISOString().slice(0, 10);
    }

    // Sync active preset chips
    var presetBtns = document.querySelectorAll('[data-preset-slug]');
    presetBtns.forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-preset-slug') === state.calcSlug);
    });
    var seatBtns = document.querySelectorAll('[data-seat-val]');
    seatBtns.forEach(function (btn) {
      btn.classList.toggle('is-active', parseInt(btn.getAttribute('data-seat-val'), 10) === state.calcSeats);
    });
    var cycleBtns = document.querySelectorAll('[data-cycle]');
    cycleBtns.forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-cycle') === state.calcCycle);
    });
  }

  function matchesProductFilters(prod) {
    if (state.categoryFilter !== 'ALL' && prod.category !== state.categoryFilter) {
      return false;
    }
    if (state.seatMinOnly && Number(prod.min_seats) < 2) {
      return false;
    }
    var prodChanges = state.changesBySlug[prod.slug] || [];
    if (state.changeTypeFilter === 'HAS_SHIFT' && prodChanges.length === 0) {
      return false;
    }
    if (state.changeTypeFilter !== 'ALL' && state.changeTypeFilter !== 'HAS_SHIFT') {
      var hasMatchingShift = prodChanges.some(function (c) {
        return c.change_type === state.changeTypeFilter;
      });
      if (!hasMatchingShift) return false;
    }

    if (state.searchQuery) {
      var q = state.searchQuery.toLowerCase();
      var altNames = (prod.alternatives || []).map(function (s) {
        return state.productsBySlug[s] ? state.productsBySlug[s].name : s;
      }).join(' ');
      var shiftText = prodChanges.map(function (c) {
        return c.headline + ' ' + c.change_type;
      }).join(' ');
      var haystack = (
        prod.name + ' ' +
        prod.vendor + ' ' +
        prod.category + ' ' +
        prod.primary_tier + ' ' +
        prod.pricing_model_note + ' ' +
        prod.ai_credit_policy + ' ' +
        altNames + ' ' +
        shiftText
      ).toLowerCase();
      if (haystack.indexOf(q) === -1) return false;
    }
    return true;
  }

  function renderDrawerContent(prod) {
    var changes = state.changesBySlug[prod.slug] || [];
    var html = '<div class="diff-timeline">';
    if (changes.length === 0) {
      html += '<div class="diff-entry">' +
        '<div class="diff-headline">Baseline Pricing &amp; Packaging Profile</div>' +
        '<p style="margin:6px 0;">' + escapeHtml(prod.pricing_model_note) + ' AI Policy: ' + escapeHtml(prod.ai_credit_policy) + '</p>' +
        '<div class="diff-links">' +
          '<a href="' + escapeHtml(prod.wayback_url) + '" target="_blank" rel="noopener noreferrer">Verify Historical Snapshots on Wayback Machine</a>' +
          '<a href="' + escapeHtml(prod.pricing_url) + '" target="_blank" rel="noopener noreferrer">Official Pricing Page</a>' +
          '<a href="' + escapeHtml(prod.changelog_url) + '" target="_blank" rel="noopener noreferrer">Official Changelog</a>' +
        '</div>' +
      '</div>';
    } else {
      changes.forEach(function (chg) {
        html += '<div class="diff-entry" id="' + escapeHtml(chg.id) + '">' +
          '<div class="diff-entry-head">' +
            '<span class="' + badgeClassForType(chg.change_type) + '">' + escapeHtml(chg.change_type) + '</span>' +
            '<span class="diff-date">' + escapeHtml(chg.effective_date) + '</span>' +
            '<span class="diff-headline">' + escapeHtml(chg.headline) + '</span>' +
          '</div>' +
          '<div class="diff-ba-grid">' +
            '<div class="diff-col">' +
              '<div class="diff-col-label">Before Shift</div>' +
              '<div>' + escapeHtml(chg.before_spec) + '</div>' +
            '</div>' +
            '<div class="diff-col">' +
              '<div class="diff-col-label">After Shift (Est. 10-Seat Impact: +' + formatUsd(chg.ten_seat_annual_delta_usd) + '/yr)</div>' +
              '<div>' + escapeHtml(chg.after_spec) + '</div>' +
            '</div>' +
          '</div>' +
          '<div class="prod-vendor">Procurement Note: ' + escapeHtml(chg.procurement_note) + '</div>' +
          '<div class="diff-links">' +
            '<a href="' + escapeHtml(chg.wayback_url) + '" target="_blank" rel="noopener noreferrer">Wayback Pricing Diff</a>' +
            '<a href="' + escapeHtml(chg.source_url) + '" target="_blank" rel="noopener noreferrer">Official Vendor Reference</a>' +
            '<a href="' + escapeHtml(prod.changelog_url) + '" target="_blank" rel="noopener noreferrer">Release Notes</a>' +
          '</div>' +
        '</div>';
      });
    }
    html += '</div>';
    return html;
  }

  function renderDirectory() {
    if (!state.db) return;
    var tableView = document.getElementById('products-table-view');
    var timelineView = document.getElementById('changes-timeline-view');
    var tbody = document.getElementById('saas-table-body');
    var counterEl = document.getElementById('result-counter');

    document.getElementById('tab-products').classList.toggle('is-active', state.viewMode === 'products');
    document.getElementById('tab-changes').classList.toggle('is-active', state.viewMode === 'changes');

    if (state.viewMode === 'products') {
      tableView.hidden = false;
      timelineView.hidden = true;

      var filtered = state.db.products.filter(matchesProductFilters);
      counterEl.textContent = 'Showing ' + filtered.length + ' of ' + state.db.products.length + ' SaaS products';

      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7">No SaaS tools match the active filter criteria. Click Reset Filters to view all 100 tools.</td></tr>';
        return;
      }

      var rowsHtml = '';
      filtered.forEach(function (prod) {
        var isExpanded = Boolean(state.expandedSlugs[prod.slug]);
        var seatLabel = prod.min_seats > 1
          ? '<span class="badge badge-seat">Min ' + prod.min_seats + ' seats</span>'
          : '<span class="prod-vendor">1-seat min</span>';
        var shiftLabel = prod.latest_change_type === 'TRACKED_BASELINE'
          ? '<span class="badge badge-baseline">TRACKED</span>'
          : '<span class="' + badgeClassForType(prod.latest_change_type) + '">' + escapeHtml(prod.latest_change_type) + '</span>' +
            '<div class="prod-vendor mono">' + escapeHtml(prod.latest_change_date) + '</div>';

        rowsHtml += '<tr class="product-row" data-row-slug="' + escapeHtml(prod.slug) + '">' +
          '<td>' +
            '<div class="prod-title">' + escapeHtml(prod.name) + '</div>' +
            '<div class="prod-vendor">' + escapeHtml(prod.vendor) + '</div>' +
          '</td>' +
          '<td>' + escapeHtml(prod.category) + '</td>' +
          '<td>' +
            '<div class="mono">' + formatUsd(prod.annual_seat_usd) + ' / ' + formatUsd(prod.monthly_seat_usd) + '</div>' +
            '<div class="prod-vendor">' + escapeHtml(prod.primary_tier) + '</div>' +
          '</td>' +
          '<td>' + seatLabel + '</td>' +
          '<td>' + escapeHtml(prod.free_tier_status) + '</td>' +
          '<td>' + shiftLabel + '</td>' +
          '<td>' +
            '<div class="row-actions">' +
              '<button type="button" class="mini-btn mini-btn-primary" data-action="simulate" data-slug="' + escapeHtml(prod.slug) + '">Simulate TCO</button>' +
              '<a href="tools/' + escapeHtml(prod.slug) + '.html" class="mini-btn">Profile</a>' +
              '<button type="button" class="mini-btn" data-action="toggle-diff" data-slug="' + escapeHtml(prod.slug) + '">' +
                (isExpanded ? 'Hide Diff' : (prod.change_count > 0 ? 'Diff (' + prod.change_count + ')' : 'Wayback')) +
              '</button>' +
            '</div>' +
          '</td>' +
        '</tr>';

        if (isExpanded) {
          rowsHtml += '<tr class="diff-drawer-row"><td colspan="7">' + renderDrawerContent(prod) + '</td></tr>';
        }
      });
      tbody.innerHTML = rowsHtml;
    } else {
      tableView.hidden = true;
      timelineView.hidden = false;

      var filteredChanges = state.db.changes.filter(function (chg) {
        var prod = state.productsBySlug[chg.slug];
        if (!prod) return false;
        if (state.categoryFilter !== 'ALL' && chg.category !== state.categoryFilter) return false;
        if (state.seatMinOnly && Number(prod.min_seats) < 2) return false;
        if (state.changeTypeFilter !== 'ALL' && state.changeTypeFilter !== 'HAS_SHIFT' && chg.change_type !== state.changeTypeFilter) {
          return false;
        }
        if (state.searchQuery) {
          var q = state.searchQuery.toLowerCase();
          var text = (chg.product_name + ' ' + chg.headline + ' ' + chg.before_spec + ' ' + chg.after_spec + ' ' + chg.change_type).toLowerCase();
          if (text.indexOf(q) === -1) return false;
        }
        return true;
      });

      counterEl.textContent = 'Showing ' + filteredChanges.length + ' verified pricing & packaging shifts';

      if (filteredChanges.length === 0) {
        timelineView.innerHTML = '<p style="padding:16px 0;">No verified historical shifts match the current filter.</p>';
        return;
      }

      var cardsHtml = '';
      filteredChanges.forEach(function (chg) {
        cardsHtml += '<article class="change-card" id="feed-' + escapeHtml(chg.id) + '">' +
          '<div class="diff-entry-head">' +
            '<span class="' + badgeClassForType(chg.change_type) + '">' + escapeHtml(chg.change_type) + '</span>' +
            '<span class="diff-date">' + escapeHtml(chg.effective_date) + '</span>' +
            '<strong>' + escapeHtml(chg.product_name) + '</strong>' +
            '<span class="prod-vendor">(' + escapeHtml(chg.category) + ')</span>' +
          '</div>' +
          '<div class="diff-headline" style="margin-bottom:6px;">' + escapeHtml(chg.headline) + '</div>' +
          '<div class="diff-ba-grid">' +
            '<div class="diff-col"><div class="diff-col-label">Before</div><div>' + escapeHtml(chg.before_spec) + '</div></div>' +
            '<div class="diff-col"><div class="diff-col-label">After (+' + formatUsd(chg.ten_seat_annual_delta_usd) + '/yr on 10 seats)</div><div>' + escapeHtml(chg.after_spec) + '</div></div>' +
          '</div>' +
          '<div class="prod-vendor">Procurement Note: ' + escapeHtml(chg.procurement_note) + '</div>' +
          '<div class="diff-links">' +
            '<button type="button" class="mini-btn mini-btn-primary" data-action="simulate" data-slug="' + escapeHtml(chg.slug) + '">Compare Lean Alternatives in TCO Calculator</button>' +
            '<a href="' + escapeHtml(chg.wayback_url) + '" target="_blank" rel="noopener noreferrer">Verify on Wayback Machine</a>' +
            '<a href="' + escapeHtml(chg.source_url) + '" target="_blank" rel="noopener noreferrer">Official Pricing Source</a>' +
          '</div>' +
        '</article>';
      });
      timelineView.innerHTML = cardsHtml;
    }
  }

  function applyQueryParams() {
    var params = new URLSearchParams(window.location.search || '');
    var qProd = params.get('tool') || params.get('product');
    var qCat = params.get('category');
    var qType = params.get('type');
    var qSeats = params.get('seats');

    if (qProd && state.productsBySlug[qProd]) {
      state.calcSlug = qProd;
      state.expandedSlugs[qProd] = true;
    }
    if (qCat && state.db && state.db.categories.indexOf(qCat) !== -1) {
      state.categoryFilter = qCat;
    }
    if (qType) {
      state.changeTypeFilter = qType;
      state.viewMode = 'changes';
    }
    if (qSeats) {
      var parsed = parseInt(qSeats, 10);
      if (parsed >= 1 && parsed <= 1000) {
        state.calcSeats = parsed;
        document.getElementById('calc-seats-input').value = String(parsed);
      }
    }
  }

  function bindEvents() {
    var prodSelect = document.getElementById('calc-product-select');
    var seatsInput = document.getElementById('calc-seats-input');
    var searchInput = document.getElementById('search-input');
    var catSelect = document.getElementById('category-filter');
    var typeSelect = document.getElementById('change-type-filter');
    var seatMinCheck = document.getElementById('seat-min-only');

    prodSelect.addEventListener('change', function () {
      state.calcSlug = prodSelect.value;
      renderCalculator();
    });

    seatsInput.addEventListener('input', function () {
      var v = parseInt(seatsInput.value, 10);
      if (!isNaN(v) && v >= 1) {
        state.calcSeats = Math.min(1000, v);
        renderCalculator();
      }
    });

    document.getElementById('preset-buttons').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-preset-slug]');
      if (!btn) return;
      var slug = btn.getAttribute('data-preset-slug');
      if (state.productsBySlug[slug]) {
        state.calcSlug = slug;
        prodSelect.value = slug;
        renderCalculator();
      }
    });

    document.querySelectorAll('[data-seat-val]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var val = parseInt(btn.getAttribute('data-seat-val'), 10);
        state.calcSeats = val;
        seatsInput.value = String(val);
        renderCalculator();
      });
    });

    document.querySelectorAll('[data-cycle]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.calcCycle = btn.getAttribute('data-cycle');
        renderCalculator();
      });
    });

    document.getElementById('btn-print-brief').addEventListener('click', function () {
      window.print();
    });

    searchInput.addEventListener('input', function () {
      state.searchQuery = searchInput.value.trim();
      renderDirectory();
    });

    catSelect.addEventListener('change', function () {
      state.categoryFilter = catSelect.value;
      renderDirectory();
    });

    typeSelect.addEventListener('change', function () {
      state.changeTypeFilter = typeSelect.value;
      renderDirectory();
    });

    seatMinCheck.addEventListener('change', function () {
      state.seatMinOnly = seatMinCheck.checked;
      renderDirectory();
    });

    document.getElementById('tab-products').addEventListener('click', function () {
      state.viewMode = 'products';
      renderDirectory();
    });

    document.getElementById('tab-changes').addEventListener('click', function () {
      state.viewMode = 'changes';
      renderDirectory();
    });

    document.getElementById('btn-reset-filters').addEventListener('click', function () {
      state.searchQuery = '';
      state.categoryFilter = 'ALL';
      state.changeTypeFilter = 'ALL';
      state.seatMinOnly = false;
      searchInput.value = '';
      catSelect.value = 'ALL';
      typeSelect.value = 'ALL';
      seatMinCheck.checked = false;
      renderDirectory();
    });

    document.getElementById('directory-workspace').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      var action = btn.getAttribute('data-action');
      var slug = btn.getAttribute('data-slug');
      if (!slug || !state.productsBySlug[slug]) return;

      if (action === 'simulate') {
        state.calcSlug = slug;
        prodSelect.value = slug;
        renderCalculator();
        document.getElementById('tco-calculator').scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else if (action === 'toggle-diff') {
        state.expandedSlugs[slug] = !state.expandedSlugs[slug];
        renderDirectory();
      }
    });
  }

  function updateFooterStats() {
    if (!state.db) return;
    var summary = state.db.summary || {};
    document.getElementById('stat-total-products').textContent = String(summary.total_products || state.db.products.length);
    document.getElementById('stat-total-changes').textContent = String(summary.total_verified_changes || state.db.changes.length);
    document.getElementById('stat-shift-count').textContent = String(summary.total_verified_changes || state.db.changes.length);
    document.getElementById('stat-seat-traps').textContent = String(summary.seat_minimum_products || 0);
    document.getElementById('stat-generated-at').textContent = state.db.generated_at || '--';
  }

  function init() {
    Promise.all([
      fetch('data/saas_database.json').then(function (r) {
        if (!r.ok) throw new Error('Failed to load saas_database.json');
        return r.json();
      }),
      fetch('data/affiliate_config.json').then(function (r) {
        if (!r.ok) return {};
        return r.json();
      }).catch(function () { return {}; })
    ]).then(function (results) {
      state.db = results[0];
      state.affiliate = results[1];

      state.productsBySlug = {};
      state.changesBySlug = {};
      state.db.products.forEach(function (p) {
        state.productsBySlug[p.slug] = p;
        state.changesBySlug[p.slug] = [];
      });
      state.db.changes.forEach(function (c) {
        if (!state.changesBySlug[c.slug]) state.changesBySlug[c.slug] = [];
        state.changesBySlug[c.slug].push(c);
      });

      applyQueryParams();
      populateSelectControls();
      document.getElementById('change-type-filter').value = state.changeTypeFilter;
      updateFooterStats();
      bindEvents();
      renderCalculator();
      renderDirectory();
    }).catch(function (err) {
      var tbody = document.getElementById('saas-table-body');
      if (tbody) {
        tbody.innerHTML = '<tr><td colspan="7">Unable to load pricing database: ' + escapeHtml(err.message) + '</td></tr>';
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
