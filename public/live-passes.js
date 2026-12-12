(function () {
  'use strict';

  var REFRESH_INTERVAL_MS = 5 * 60 * 1000;
  var THUMB_CLASSES = ['thumb-brown', 'thumb-bluegrey', 'thumb-terracotta', 'thumb-teal', 'thumb-ochre', 'thumb-green'];

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getUnits() {
    try {
      if (window.LiveRoadStatusUnits && typeof window.LiveRoadStatusUnits.get === 'function') {
        return window.LiveRoadStatusUnits.get();
      }
      return localStorage.getItem('lrs_preferred_units') || 'metric';
    } catch (e) {
      return 'metric';
    }
  }

  function formatElevation(pass, units) {
    if (units === 'imperial') {
      return Number(pass.elevation_ft || Math.round(pass.elevation_m * 3.28084)).toLocaleString() + ' ft';
    }
    return Number(pass.elevation_m).toLocaleString() + ' m';
  }

  function formatTemp(weather, units) {
    if (!weather) return null;
    if (units === 'imperial') {
      return Math.round(weather.tempF) + ' °F';
    }
    return Math.round(weather.tempC) + ' °C';
  }

  function formatWind(weather, units) {
    if (!weather) return '—';
    if (units === 'imperial') {
      return weather.windMph + ' mph (gusts ' + weather.windGustMph + ' mph)';
    }
    return weather.windKmh + ' km/h (gusts ' + weather.windGustKmh + ' km/h)';
  }

  function formatSnowDepth(weather, units) {
    if (!weather) return '—';
    if (units === 'imperial') {
      return weather.snowDepthIn + ' in';
    }
    return weather.snowDepthCm + ' cm';
  }

  function formatVisibility(weather, units) {
    if (!weather || weather.visibilityKm == null) return '—';
    if (units === 'imperial') {
      return weather.visibilityMi + ' mi';
    }
    return weather.visibilityKm + ' km';
  }

  function formatRelative(isoString) {
    if (!isoString) return null;
    var diffMs = Date.now() - new Date(isoString).getTime();
    if (!isFinite(diffMs) || diffMs < 0) return 'just now';
    var diffMin = Math.max(1, Math.round(diffMs / 60000));
    if (diffMin < 60) return diffMin + ' min ago';
    var diffHr = Math.round(diffMin / 60);
    if (diffHr < 24) return diffHr + ' hr ago';
    return Math.round(diffHr / 24) + ' d ago';
  }

  function statusShortText(status) {
    if (status === 'open') return 'Open';
    if (status === 'restricted') return 'Restricted';
    if (status === 'closed') return 'Closed';
    return 'Unverified';
  }

  function statusPillClass(status) {
    if (status === 'open') return 'status-open';
    if (status === 'restricted') return 'status-restricted';
    if (status === 'closed') return 'status-closed';
    return 'status-unverified';
  }

  function buildCardHtml(pass, index, units) {
    var thumbClass = THUMB_CLASSES[index % THUMB_CLASSES.length];
    var tempText = formatTemp(pass.weather, units);
    var elevText = formatElevation(pass, units);
    var detailParts = [pass.country, elevText];
    if (tempText) detailParts.push(tempText);
    if (pass.weather && pass.weather.condition) detailParts.push(pass.weather.condition);

    var footerDotColor = pass.statusSource === 'live-dot' ? '#22c55e' : '#f59e0b';
    var footerText = pass.last_verified_at
      ? 'DOT verified ' + formatRelative(pass.last_verified_at)
      : pass.weather
        ? 'Weather live · DOT unverified'
        : 'Awaiting live feed';

    return (
      '<article class="card-base pass-card" data-pass-slug="' + escapeHtml(pass.slug) + '"' +
      ' data-status="' + escapeHtml(pass.status) + '"' +
      ' data-name="' + escapeHtml((pass.name + ' ' + pass.country + ' ' + pass.region).toLowerCase()) + '"' +
      (pass.last_verified_at ? ' data-verified-at="' + escapeHtml(pass.last_verified_at) + '"' : '') +
      ' style="cursor:pointer;" tabindex="0" role="link" aria-label="' + escapeHtml(pass.name + ' road status') + '">' +
        '<div class="pass-thumb ' + thumbClass + '">' +
          '<svg class="pass-thumb-svg"><use href="#topo-pattern"/></svg>' +
          '<span class="status-pill ' + statusPillClass(pass.status) + ' pass-thumb-pill">' + escapeHtml(statusShortText(pass.status)) + '</span>' +
        '</div>' +
        '<div class="pass-body">' +
          '<h3 class="pass-name">' + escapeHtml(pass.name) + '</h3>' +
          '<div class="pass-details">' + escapeHtml(detailParts.join(' · ')) + '</div>' +
          '<div class="pass-footer">' +
            '<span class="live-dot" style="background-color:' + footerDotColor + ';"></span>' +
            '<span>' + escapeHtml(footerText) + '</span>' +
          '</div>' +
        '</div>' +
      '</article>'
    );
  }

  function bindCardNavigation(container) {
    container.querySelectorAll('.pass-card[data-pass-slug]').forEach(function (card) {
      if (card.getAttribute('data-nav-bound') === '1') return;
      card.setAttribute('data-nav-bound', '1');
      var slug = card.getAttribute('data-pass-slug');
      var go = function () {
        if (slug) window.location.href = '/passes/' + encodeURIComponent(slug) + '/';
      };
      card.addEventListener('click', go);
      card.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          go();
        }
      });
    });
  }

  // ============================
  // HOMEPAGE LIVE HYDRATION
  // ============================
  function initHomepage() {
    var grid = document.getElementById('passCardGrid');
    if (!grid) return;

    var featuredCards = Array.prototype.slice.call(grid.querySelectorAll('.pass-card[data-pass-slug]'));
    var featuredSlugs = featuredCards.map(function (c) {
      return c.getAttribute('data-pass-slug');
    }).filter(Boolean);

    var cachedFeaturedPasses = null;
    var lastRenderedPasses = null;
    var activeStatus = 'all';
    var activeQuery = '';
    var searchTimer = null;

    // Create subtle live status bar above the pass grid
    var metaBar = document.getElementById('lrsLiveGridMeta');
    if (!metaBar) {
      metaBar = document.createElement('div');
      metaBar.id = 'lrsLiveGridMeta';
      metaBar.style.cssText = 'font-size:0.85rem; color:var(--muted,#475569); margin:-10px 0 16px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;';
      grid.parentNode.insertBefore(metaBar, grid);
    }

    function renderGrid(passes, metaText, showReset) {
      lastRenderedPasses = passes;
      var units = getUnits();
      if (!passes || passes.length === 0) {
        grid.innerHTML =
          '<div style="grid-column:1/-1; padding:32px; text-align:center; border:1px dashed var(--line,#cbd5e1); border-radius:12px; color:var(--muted,#475569);">' +
          'No passes matched your filter. <button type="button" id="lrsInlineResetBtn" style="margin-left:8px; color:var(--accent,#15803d); font-weight:700; background:none; border:none; cursor:pointer; text-decoration:underline;">Reset filters</button>' +
          '</div>';
        var rb = document.getElementById('lrsInlineResetBtn');
        if (rb) rb.addEventListener('click', function () { window.resetFilter(); });
      } else {
        grid.innerHTML = passes.map(function (p, i) { return buildCardHtml(p, i, units); }).join('');
        bindCardNavigation(grid);
      }

      var resetHtml = showReset
        ? ' <a href="#live-status" id="lrsGridResetLink" style="color:var(--accent,#15803d); font-weight:600; text-decoration:underline;">Show featured passes</a>'
        : '';
      metaBar.innerHTML = '<span>' + escapeHtml(metaText) + '</span><span>' + resetHtml + '</span>';
      var rl = document.getElementById('lrsGridResetLink');
      if (rl) {
        rl.addEventListener('click', function (e) {
          e.preventDefault();
          window.resetFilter();
        });
      }
    }

    function updateHeroPill(passes) {
      var pill = document.querySelector('.hero-pill-link');
      if (!pill || !passes || passes.length === 0) return;
      var target = passes.find(function (p) { return p.statusSource === 'live-dot' && p.weather; }) || passes[0];
      if (!target) return;
      var units = getUnits();
      var temp = formatTemp(target.weather, units);
      var statusWord = target.status === 'unverified' ? 'weather live' : target.status;
      var parts = ['Live: ' + target.name + ', ' + target.country, statusWord];
      if (temp) parts.push(temp);
      pill.textContent = parts.join(' · ') + ' ›';
      pill.onclick = function (e) {
        e.preventDefault();
        window.location.href = '/passes/' + encodeURIComponent(target.slug) + '/';
      };
    }

    function loadFeatured() {
      var slugsParam = featuredSlugs.join(',');
      if (!slugsParam) return;
      metaBar.textContent = 'Refreshing live DOT feeds and summit weather...';
      fetch('/api/passes?slugs=' + encodeURIComponent(slugsParam))
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (!data || !data.success || !Array.isArray(data.passes)) return;
          cachedFeaturedPasses = data.passes;
          updateHeroPill(data.passes);
          if (!activeQuery && activeStatus === 'all') {
            var synced = formatRelative(data.updatedAt) || 'just now';
            renderGrid(data.passes, 'Live telemetry synced ' + synced + ' · Click any pass for full report', false);
          }
        })
        .catch(function () {
          bindCardNavigation(grid);
        });
    }

    function runLiveSearchOrFilter() {
      var input = document.getElementById('heroSearchInput');
      activeQuery = input ? String(input.value || '').trim() : '';

      if (!activeQuery && activeStatus === 'all') {
        if (cachedFeaturedPasses) {
          renderGrid(cachedFeaturedPasses, 'Live telemetry active · Click any pass for full report', false);
        }
        return;
      }

      if (!activeQuery && cachedFeaturedPasses && activeStatus !== 'all') {
        var localFiltered = cachedFeaturedPasses.filter(function (p) { return p.status === activeStatus; });
        if (localFiltered.length > 0) {
          renderGrid(localFiltered, 'Filtered featured passes (' + statusShortText(activeStatus) + ')', true);
          return;
        }
      }

      metaBar.textContent = 'Searching all 881 passes with live telemetry...';
      var url = '/api/passes?limit=12';
      if (activeQuery) url += '&q=' + encodeURIComponent(activeQuery);
      if (activeStatus !== 'all') url += '&status=' + encodeURIComponent(activeStatus);

      fetch(url)
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (!data || !data.success || !Array.isArray(data.passes)) return;
          var label = 'Showing ' + data.passes.length + ' of ' + (data.totalMatches || data.passes.length) + ' matching passes';
          if (activeQuery) label += ' for "' + activeQuery + '"';
          renderGrid(data.passes, label, true);
        })
        .catch(function () {});
    }

    // Override homepage filter hooks cleanly so live search works across all 881 passes
    window.applyFilters = function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(runLiveSearchOrFilter, 220);
    };

    window.setStatusFilter = function (status, el) {
      activeStatus = status || 'all';
      document.querySelectorAll('section#live-status .filter-chip').forEach(function (btn) {
        btn.classList.remove('active');
      });
      if (el) el.classList.add('active');
      runLiveSearchOrFilter();
    };

    window.handleSearch = function () {
      runLiveSearchOrFilter();
      var target = document.getElementById('live-status');
      if (target) target.scrollIntoView({ behavior: 'smooth' });
    };

    window.quickFilter = function (term) {
      var searchInput = document.getElementById('heroSearchInput');
      if (searchInput) searchInput.value = term;
      activeStatus = 'all';
      document.querySelectorAll('section#live-status .filter-chip').forEach(function (btn) {
        btn.classList.toggle('active', btn.getAttribute('data-filter') === 'all');
      });
      runLiveSearchOrFilter();
      var target = document.getElementById('live-status');
      if (target) target.scrollIntoView({ behavior: 'smooth' });
    };

    window.resetFilter = function () {
      var searchInput = document.getElementById('heroSearchInput');
      if (searchInput) searchInput.value = '';
      activeQuery = '';
      activeStatus = 'all';
      document.querySelectorAll('section#live-status .filter-chip').forEach(function (btn) {
        btn.classList.toggle('active', btn.getAttribute('data-filter') === 'all');
      });
      if (cachedFeaturedPasses) {
        renderGrid(cachedFeaturedPasses, 'Live telemetry active · Click any pass for full report', false);
      }
    };

    window.addEventListener('unitsChanged', function () {
      if (lastRenderedPasses) {
        renderGrid(lastRenderedPasses, metaBar.querySelector('span')?.textContent || '', Boolean(activeQuery || activeStatus !== 'all'));
      }
      if (cachedFeaturedPasses) updateHeroPill(cachedFeaturedPasses);
    });

    bindCardNavigation(grid);
    loadFeatured();
    setInterval(function () {
      loadFeatured();
      if (activeQuery || activeStatus !== 'all') runLiveSearchOrFilter();
    }, REFRESH_INTERVAL_MS);
  }

  // ============================
  // PASS DETAIL PAGE HYDRATION
  // ============================
  function initPassDetail() {
    var mainEl = document.querySelector('main[data-pass-slug]');
    var slug = mainEl ? mainEl.getAttribute('data-pass-slug') : null;
    if (!slug) {
      var m = window.location.pathname.match(/^\/passes\/([^/]+)\/?$/);
      if (m) slug = decodeURIComponent(m[1]);
    }
    if (!slug) return;

    var lastPassData = null;

    function renderPassTelemetry(pass) {
      lastPassData = pass;
      var units = getUnits();

      // Update hero badge & status row
      var badge = document.querySelector('.pass-status-row .status-badge');
      if (badge) {
        badge.className = 'status-badge ' + statusPillClass(pass.status);
        badge.textContent = pass.statusLabel;
      }

      var statusSpans = document.querySelectorAll('.pass-status-row > span');
      if (statusSpans.length >= 3) {
        if (pass.last_verified_at) {
          statusSpans[2].textContent = 'Verified ' + formatRelative(pass.last_verified_at) + ' via ' + pass.status_source_name;
        } else if (pass.weather) {
          statusSpans[2].textContent = 'DOT status unverified · Summit weather live (' + formatRelative(pass.weather.updatedAt) + ')';
        } else {
          statusSpans[2].textContent = 'Status unverified — awaiting live DOT feed';
        }
      }

      // Inject or update live telemetry card inside .main-col
      var mainCol = document.querySelector('.main-col');
      if (mainCol) {
        var box = document.getElementById('lrs-live-telemetry-card');
        if (!box) {
          box = document.createElement('div');
          box.id = 'lrs-live-telemetry-card';
          box.className = 'info-card';
          mainCol.insertBefore(box, mainCol.firstChild);
        }

        var w = pass.weather;
        var alertsHtml = '';
        if (Array.isArray(pass.alerts) && pass.alerts.length > 0) {
          alertsHtml =
            '<div style="background:#fef2f2; border-left:4px solid #dc2626; padding:12px 16px; border-radius:6px; margin-top:16px; color:#991b1b; font-size:0.92rem;">' +
            '<strong>Active NWS Weather Alert:</strong> ' +
            pass.alerts.map(function (a) { return escapeHtml(a.headline || a.event); }).join(' | ') +
            '</div>';
        }

        var weatherGridHtml = w
          ? '<div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(140px, 1fr)); gap:12px; margin-top:16px;">' +
              '<div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px;">' +
                '<div style="font-size:0.75rem; color:#64748b; text-transform:uppercase;">Summit Temp</div>' +
                '<div style="font-size:1.25rem; font-weight:700; color:#0f172a;">' + escapeHtml(formatTemp(w, units)) + '</div>' +
                '<div style="font-size:0.78rem; color:#475569;">Feels like ' + escapeHtml(units === 'imperial' ? Math.round(w.apparentTempF) + ' °F' : Math.round(w.apparentTempC) + ' °C') + '</div>' +
              '</div>' +
              '<div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px;">' +
                '<div style="font-size:0.75rem; color:#64748b; text-transform:uppercase;">Conditions</div>' +
                '<div style="font-size:1.1rem; font-weight:700; color:#0f172a;">' + escapeHtml(w.condition) + '</div>' +
                '<div style="font-size:0.78rem; color:#475569;">Visibility: ' + escapeHtml(formatVisibility(w, units)) + '</div>' +
              '</div>' +
              '<div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px;">' +
                '<div style="font-size:0.75rem; color:#64748b; text-transform:uppercase;">Summit Wind</div>' +
                '<div style="font-size:1.05rem; font-weight:700; color:#0f172a;">' + escapeHtml(units === 'imperial' ? w.windMph + ' mph' : w.windKmh + ' km/h') + '</div>' +
                '<div style="font-size:0.78rem; color:#475569;">Gusts: ' + escapeHtml(units === 'imperial' ? w.windGustMph + ' mph' : w.windGustKmh + ' km/h') + '</div>' +
              '</div>' +
              '<div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:12px;">' +
                '<div style="font-size:0.75rem; color:#64748b; text-transform:uppercase;">Snow Depth</div>' +
                '<div style="font-size:1.15rem; font-weight:700; color:#0f172a;">' + escapeHtml(formatSnowDepth(w, units)) + '</div>' +
                '<div style="font-size:0.78rem; color:#475569;">Recent snowfall: ' + escapeHtml(w.snowfallCm + ' cm') + '</div>' +
              '</div>' +
            '</div>'
          : '<p style="color:#64748b; margin-top:12px;">Live weather telemetry currently unavailable for this coordinate.</p>';

        box.innerHTML =
          '<div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:10px;">' +
            '<h2 style="margin:0;">Live Telemetry &amp; Summit Weather</h2>' +
            '<span class="status-badge ' + statusPillClass(pass.status) + '">' + escapeHtml(pass.statusLabel) + '</span>' +
          '</div>' +
          '<p style="margin-bottom:8px;"><strong>Official Road Feed:</strong> ' + escapeHtml(pass.statusDetail) + '</p>' +
          '<p style="font-size:0.84rem; color:#64748b; margin-bottom:0;">' +
            (pass.last_verified_at
              ? 'DOT status verified ' + escapeHtml(formatRelative(pass.last_verified_at)) + ' · '
              : '') +
            (w ? 'Summit weather updated ' + escapeHtml(formatRelative(w.updatedAt)) + ' via Open-Meteo' : '') +
          '</p>' +
          weatherGridHtml +
          alertsHtml;
      }
    }

    function fetchPass() {
      fetch('/api/passes?slug=' + encodeURIComponent(slug))
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data && data.success && data.pass) {
            renderPassTelemetry(data.pass);
          }
        })
        .catch(function () {});
    }

    window.addEventListener('unitsChanged', function () {
      if (lastPassData) renderPassTelemetry(lastPassData);
    });

    fetchPass();
    setInterval(fetchPass, REFRESH_INTERVAL_MS);
  }

  document.addEventListener('DOMContentLoaded', function () {
    initHomepage();
    initPassDetail();
  });
})();
