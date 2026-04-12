/**
 * KODSPOT — Premium QR Service Card v7
 * A6 (105 × 148 mm) @ 300 DPI  =  1240 × 1748 px
 *
 * Design spec:
 *   – Light hospital-grade palette (#2F6F7E primary)
 *   – Poppins (sans) + Playfair Display (serif) fonts
 *   – mm-based layout grid converted to pixels
 *   – QR: 65 mm container → 768 px, inner 55 mm → 650 px
 *   – 4-module quiet zone, premium shadow
 *   – Gradient CTA pill, numbered feature bullets
 *   – Outer 1.5 px #BFD8E2 border, 10 px radius
 *
 * Conversion: 1 mm = 300 / 25.4 ≈ 11.811 px
 */
var HospitalQR = (function () {
  'use strict';

  /* ── Canvas constants ───────────────────────────────── */
  var W = 1240, H = 1748, CX = W / 2;

  /* mm → px at 300 DPI */
  function mm(v) { return Math.round(v * 300 / 25.4); }

  /* ── Font stacks (Poppins / Playfair loaded at runtime) */
  var POPPINS  = 'Poppins, "Segoe UI", Roboto, Arial, sans-serif';
  var PLAYFAIR = '"Playfair Display", "Libre Baskerville", Georgia, serif';
  var MONO     = '"SF Mono", "Cascadia Code", Consolas, monospace';

  /* ── Ensure Google Fonts are loaded before drawing ──── */
  var _fontsReady = false;
  function ensureFonts() {
    if (_fontsReady) return Promise.resolve();
    return new Promise(function (ok) {
      // Check if already in <head>
      if (document.querySelector('link[href*="fonts.googleapis.com/css2"][href*="Poppins"]')) {
        _fontsReady = true; return ok();
      }
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = 'https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&family=Playfair+Display:wght@700&display=swap';
      link.onload = function () {
        // Give browser a moment to parse font faces
        document.fonts.ready.then(function () { _fontsReady = true; ok(); });
      };
      link.onerror = function () { _fontsReady = true; ok(); }; // degrade to fallback
      document.head.appendChild(link);
    });
  }

  /* ═══════════════════════════════════════════════════════
   *  COLOR SYSTEM (exact spec values)
   * ═══════════════════════════════════════════════════════ */
  var THEMES = {
    cleanBlue: {
      id: 'cleanBlue', label: 'Hospital Blue',
      /* backgrounds */
      cardBg:     '#F7F9FA',
      borderStroke: '#BFD8E2',
      /* header */
      primary:    '#2F6F7E',
      secondary:  '#A9C7D3',
      /* text */
      textDark:   '#2B2B2B',
      subtext:    '#7A8A92',
      /* QR */
      qrFg:       '#1F2933',
      qrBg:       '#FFFFFF',
      /* title bar */
      titleBarBg: '#EAF3F6',
      /* CTA gradient */
      ctaLeft:    '#2F6F7E',
      ctaRight:   '#4A90A4',
      ctaText:    '#FFFFFF',
      /* accent */
      accent:     '#2F6F7E',
      /* footer */
      footerColor:'#A0AEB5',
      /* swatch for theme picker */
      swatch:     '#2F6F7E'
    },
    teal: {
      id: 'teal', label: 'Medical Teal',
      cardBg: '#F4FAF8', borderStroke: '#B8D8CA',
      primary: '#0D7356', secondary: '#A8D4C0',
      textDark: '#1A2E26', subtext: '#5A7A6A',
      qrFg: '#1A2E26', qrBg: '#FFFFFF',
      titleBarBg: '#E6F4ED',
      ctaLeft: '#0D7356', ctaRight: '#2A9A74',
      ctaText: '#FFFFFF', accent: '#0D7356',
      footerColor: '#8FB0A0', swatch: '#0D7356'
    },
    slate: {
      id: 'slate', label: 'Professional',
      cardBg: '#F5F6F8', borderStroke: '#C4CAD5',
      primary: '#3A4560', secondary: '#B0BACA',
      textDark: '#1E2636', subtext: '#6A7590',
      qrFg: '#1E2636', qrBg: '#FFFFFF',
      titleBarBg: '#EBEEF3',
      ctaLeft: '#3A4560', ctaRight: '#566A85',
      ctaText: '#FFFFFF', accent: '#3A4560',
      footerColor: '#9AA4B2', swatch: '#3A4560'
    },
    purple: {
      id: 'purple', label: 'Royal Purple',
      cardBg: '#F8F5FB', borderStroke: '#D0C0E5',
      primary: '#5B3A90', secondary: '#C5ADD8',
      textDark: '#2A1748', subtext: '#7A5EA5',
      qrFg: '#2A1748', qrBg: '#FFFFFF',
      titleBarBg: '#F0EAF6',
      ctaLeft: '#5B3A90', ctaRight: '#7A58B0',
      ctaText: '#FFFFFF', accent: '#5B3A90',
      footerColor: '#A898BC', swatch: '#5B3A90'
    },
    warm: {
      id: 'warm', label: 'Warm Bronze',
      cardBg: '#FAF7F3', borderStroke: '#D8C4AE',
      primary: '#7A5230', secondary: '#C8AA88',
      textDark: '#3A2410', subtext: '#8A6A4A',
      qrFg: '#3A2410', qrBg: '#FFFFFF',
      titleBarBg: '#F4ECE2',
      ctaLeft: '#7A5230', ctaRight: '#9A7050',
      ctaText: '#FFFFFF', accent: '#7A5230',
      footerColor: '#B0A090', swatch: '#7A5230'
    },
    emerald: {
      id: 'emerald', label: 'Emerald',
      cardBg: '#F3F9F5', borderStroke: '#B0D4BE',
      primary: '#1E6B42', secondary: '#A0CCA8',
      textDark: '#0E3020', subtext: '#4A8A5E',
      qrFg: '#0E3020', qrBg: '#FFFFFF',
      titleBarBg: '#E4F2E8',
      ctaLeft: '#1E6B42', ctaRight: '#3A8A5A',
      ctaText: '#FFFFFF', accent: '#1E6B42',
      footerColor: '#8AAA96', swatch: '#1E6B42'
    }
  };

  var T = THEMES.cleanBlue;

  /* ── Drawing primitives ─────────────────────────────── */
  function rr(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function loadImg(src) {
    return new Promise(function (ok) {
      if (!src) return ok(null);
      var i = new Image(); i.crossOrigin = 'anonymous';
      i.onload  = function () { ok(i); };
      i.onerror = function () { ok(null); };
      i.src = src;
    });
  }

  function loadQrSvg(svg) {
    return loadImg('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg));
  }

  function trunc(ctx, text, maxW) {
    if (ctx.measureText(text).width <= maxW) return text;
    var d = text;
    while (ctx.measureText(d + '\u2026').width > maxW && d.length > 1) d = d.slice(0, -1);
    return d + '\u2026';
  }

  function safeName(n) {
    return (n || 'room').replace(/[^a-zA-Z0-9\s]/g, '').replace(/\s+/g, '_').substring(0, 40);
  }

  /* ═══════════════════════════════════════════════════════
   *  LAYOUT CONSTANTS (all from spec, mm → px)
   * ═══════════════════════════════════════════════════════
   *  Section        mm    px (approx)
   *  ─────────────────────────────────
   *  Top margin      5     59
   *  Header         20    236
   *  Title block    18    213
   *  QR area        60    709
   *  Instructions   30    354
   *  CTA bar        12    142
   *  Footer          8     94
   *  ─────────────────────────────────
   *  Total         148   1748
   */
  var MARGIN = mm(5);     // 59 px outer margin / safe zone
  var QR_CONTAINER = mm(65);  // ~768 px — QR is primary focal point
  var QR_INNER     = mm(62);  // ~732 px (tight ~1.5mm padding)
  var QR_PAD       = Math.round((QR_CONTAINER - QR_INNER) / 2);

  /* ═══════════════════════════════════════════════════════
   *  OUTER BORDER — 1.5 px, #BFD8E2, radius 10 px
   * ═══════════════════════════════════════════════════════ */
  function drawOuterBorder(ctx) {
    ctx.fillStyle = T.cardBg;
    ctx.fillRect(0, 0, W, H);

    // Soft outer border — subtle depth, not harsh line
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.06)';
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 2;
    ctx.strokeStyle = T.borderStroke;
    ctx.lineWidth = 3;
    rr(ctx, 8, 8, W - 16, H - 16, 14);
    ctx.stroke();
    ctx.restore();

    // Inner hairline accent
    ctx.strokeStyle = T.secondary;
    ctx.lineWidth = 0.75;
    ctx.globalAlpha = 0.5;
    rr(ctx, 16, 16, W - 32, H - 32, 10);
    ctx.stroke();
    ctx.globalAlpha = 1.0;
  }

  /* ═══════════════════════════════════════════════════════
   *  DECORATIVE SWOOSH — subtle curved accent lines
   * ═══════════════════════════════════════════════════════ */
  function drawSwoosh(ctx) {
    ctx.save();
    ctx.globalAlpha = 0.12;
    ctx.strokeStyle = T.secondary;
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';

    // Line 1 — sweeps from top-left to right
    ctx.beginPath();
    ctx.moveTo(0, mm(8));
    ctx.quadraticCurveTo(W * 0.35, mm(3), W * 0.72, mm(12));
    ctx.quadraticCurveTo(W * 0.88, mm(16), W, mm(6));
    ctx.stroke();

    // Line 2 — parallel, slightly below
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, mm(11));
    ctx.quadraticCurveTo(W * 0.30, mm(6), W * 0.65, mm(15));
    ctx.quadraticCurveTo(W * 0.85, mm(19), W, mm(10));
    ctx.stroke();

    // Line 3 — faintest
    ctx.globalAlpha = 0.06;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, mm(14));
    ctx.quadraticCurveTo(W * 0.25, mm(9), W * 0.58, mm(18));
    ctx.quadraticCurveTo(W * 0.82, mm(22), W, mm(14));
    ctx.stroke();

    ctx.restore();
  }

  /* ═══════════════════════════════════════════════════════
   *  HEADER — logo circle + hospital name + subtitle
   *  Height: 20 mm = 236 px
   * ═══════════════════════════════════════════════════════ */
  async function drawHeader(ctx, cfg) {
    var HY = MARGIN + mm(1);          // tighter top — more room for QR
    var logoD = mm(16);               // 16 mm circle — slightly smaller for hierarchy
    var logoR = logoD / 2;
    var logoX = MARGIN + mm(3);       // left edge of circle
    var logoCX = logoX + logoR;
    var logoCY = HY + logoR;

    /* ── Logo circle with soft shadow ── */
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.08)';
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath(); ctx.arc(logoCX, logoCY, logoR + 2, 0, Math.PI * 2); ctx.fill();
    ctx.restore();

    // Soft border
    ctx.strokeStyle = T.borderStroke;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(logoCX, logoCY, logoR, 0, Math.PI * 2); ctx.stroke();

    // Draw logo image (80% fill) or fallback icon
    var logoImg = null;
    if (cfg.logoUrl) logoImg = await loadImg(cfg.logoUrl);
    if (logoImg) {
      var lw = logoImg.naturalWidth || logoImg.width;
      var lh = logoImg.naturalHeight || logoImg.height;
      var sc = Math.min(logoD / lw, logoD / lh) * 0.80;
      var dw = lw * sc, dh = lh * sc;
      ctx.save();
      ctx.beginPath(); ctx.arc(logoCX, logoCY, logoR - 1, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(logoImg, logoCX - dw / 2, logoCY - dh / 2, dw, dh);
      ctx.restore();
    } else {
      // Fallback: text placeholder
      ctx.fillStyle = T.subtext;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '500 ' + Math.round(mm(3.5)) + 'px ' + POPPINS;
      ctx.fillText('LOGO', logoCX, logoCY);
    }

    /* ── Hospital name — vertically centred to logo ── */
    var textX = logoX + logoD + mm(3);
    var nameY = logoCY - mm(2.5);     // balanced visual centre relative to logo
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.textDark;
    ctx.font = '600 ' + Math.round(13 * 300 / 72) + 'px ' + POPPINS;
    var maxNameW = W - textX - MARGIN;
    ctx.fillText(trunc(ctx, (cfg.orgName || 'ORGANISATION').toUpperCase(), maxNameW), textX, nameY);

    /* ── Subtitle ── */
    ctx.fillStyle = T.subtext;
    ctx.font = '400 ' + Math.round(8 * 300 / 72) + 'px ' + POPPINS;
    var subText = (cfg.serviceTitle || 'HOUSEKEEPING') + ' SERVICES';
    ctx.fillText(trunc(ctx, subText.toUpperCase(), maxNameW), textX, nameY + mm(4.5));

    return HY + logoD;
  }

  /* ═══════════════════════════════════════════════════════
   *  DIAMOND DIVIDER — 4 mm centred
   * ═══════════════════════════════════════════════════════ */
  function drawDiamond(ctx, y) {
    var sz = mm(2); // half of 4 mm
    ctx.fillStyle = T.accent;
    ctx.beginPath();
    ctx.moveTo(CX, y - sz); ctx.lineTo(CX + sz, y);
    ctx.lineTo(CX, y + sz); ctx.lineTo(CX - sz, y);
    ctx.closePath(); ctx.fill();
    return y + mm(4);
  }

  /* ═══════════════════════════════════════════════════════
   *  TITLE BAR — "HOUSEKEEPING" in tinted band
   *  Height: 14 mm = 165 px, fill #EAF3F6, radius 6 px
   * ═══════════════════════════════════════════════════════ */
  function drawTitleBar(ctx, title, y) {
    var barH = mm(13);
    var barX = MARGIN, barW = W - MARGIN * 2;

    // Premium gradient plate — subtle top-to-bottom depth
    var grad = ctx.createLinearGradient(barX, y, barX, y + barH);
    grad.addColorStop(0, T.titleBarBg);
    grad.addColorStop(0.45, T.titleBarBg);
    grad.addColorStop(1, T.cardBg);     // fades into card bg at bottom
    ctx.fillStyle = grad;
    rr(ctx, barX, y, barW, barH, 8);
    ctx.fill();

    // Subtle inset shadow at top of bar
    ctx.save();
    ctx.clip();
    ctx.shadowColor = 'rgba(0,0,0,0.04)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = 'rgba(0,0,0,0)';
    ctx.fillRect(barX, y - 4, barW, 4);
    ctx.restore();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.textDark;
    var fontSize = Math.round(18 * 300 / 72);
    ctx.font = '700 ' + fontSize + 'px ' + PLAYFAIR;
    var label = (title || 'HOUSEKEEPING').toUpperCase();
    // letter-spacing +4 for premium elegance
    var spacing = 4;
    var totalW = 0;
    for (var c = 0; c < label.length; c++) totalW += ctx.measureText(label[c]).width + spacing;
    totalW -= spacing;
    if (totalW > barW - mm(6)) {
      ctx.fillText(trunc(ctx, label, barW - mm(6)), CX, y + barH / 2);
    } else {
      var cx = CX - totalW / 2;
      ctx.textAlign = 'left';
      for (var j = 0; j < label.length; j++) {
        ctx.fillText(label[j], cx, y + barH / 2);
        cx += ctx.measureText(label[j]).width + spacing;
      }
    }

    return y + barH + mm(1);
  }

  /* ═══════════════════════════════════════════════════════
   *  QR CODE BLOCK
   *  Container: 53 mm ≈ 626 px  (tighter around QR)
   *  Inner QR:  49 mm ≈ 579 px
   *  Border: 2 px #2F6F7E, radius 8 px
   *  Shadow: blur 8 px, 10% opacity, Y+3
   * ═══════════════════════════════════════════════════════ */
  async function drawQR(ctx, qrSvg, y) {
    var boxW = QR_CONTAINER, boxH = QR_CONTAINER;
    var bx = (W - boxW) / 2, by = y;

    // Premium layered shadow (depth, not harsh)
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.07)';
    ctx.shadowBlur = 16;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 4;
    ctx.fillStyle = T.qrBg;
    rr(ctx, bx, by, boxW, boxH, 10);
    ctx.fill();
    ctx.restore();

    // Second inner shadow pass for depth
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.03)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;
    ctx.fillStyle = T.qrBg;
    rr(ctx, bx, by, boxW, boxH, 10);
    ctx.fill();
    ctx.restore();

    // Soft border (not harsh — lower opacity)
    ctx.strokeStyle = T.secondary;
    ctx.lineWidth = 1.5;
    rr(ctx, bx, by, boxW, boxH, 10);
    ctx.stroke();

    // QR image (centred inside with padding)
    var qrImg = await loadQrSvg(qrSvg);
    if (qrImg) {
      ctx.drawImage(qrImg, bx + QR_PAD, by + QR_PAD, QR_INNER, QR_INNER);
    }

    return by + boxH;
  }

  /* ═══════════════════════════════════════════════════════
   *  QR LABEL TEXT (below QR inside the area)
   *  Line 1: "Scan to Request Cleaning Service" — 9pt Medium
   *  Line 2: "Available 24×7 for your comfort" — 7pt Regular
   * ═══════════════════════════════════════════════════════ */
  function drawQRLabels(ctx, y) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';

    // Line 1
    ctx.fillStyle = T.textDark;
    ctx.font = '500 ' + Math.round(9 * 300 / 72) + 'px ' + POPPINS;
    ctx.fillText('Scan to Request Cleaning Service', CX, y);
    y += mm(3);

    // Line 2
    ctx.fillStyle = T.subtext;
    ctx.font = '400 ' + Math.round(7 * 300 / 72) + 'px ' + POPPINS;
    ctx.fillText('Available 24\u00D77 for your comfort', CX, y);

    return y + mm(3);
  }

  /* ═══════════════════════════════════════════════════════
   *  INSTRUCTION LIST — numbered circles + left-aligned text
   *  Icon circle: 6 mm diameter, fill #2F6F7E, white number
   *  Text: Poppins Medium 10 pt
   * ═══════════════════════════════════════════════════════ */
  function drawFeatures(ctx, features, y) {
    var circD = mm(5.5);
    var circR = circD / 2;
    var indent = MARGIN + mm(9);      // left indent for circle centre
    var textX = indent + circR + mm(3);
    var rowH = mm(7);                 // 7 mm per row — compact rhythm
    var fontSize = Math.round(9.5 * 300 / 72);

    for (var i = 0; i < features.length; i++) {
      var fy = y + i * rowH;

      // Soft badge circle — tinted bg with colored number (not solid fill)
      ctx.fillStyle = T.titleBarBg;   // soft tinted background
      ctx.beginPath(); ctx.arc(indent, fy, circR, 0, Math.PI * 2); ctx.fill();
      // Subtle ring
      ctx.strokeStyle = T.secondary;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(indent, fy, circR, 0, Math.PI * 2); ctx.stroke();
      // Number in accent color (not white-on-solid)
      ctx.fillStyle = T.accent;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '600 ' + Math.round(circR * 1.1) + 'px ' + POPPINS;
      ctx.fillText(String(i + 1), indent, fy + 1);

      // Feature text — slightly lighter weight
      ctx.textAlign = 'left';
      ctx.fillStyle = T.textDark;
      ctx.font = '400 ' + fontSize + 'px ' + POPPINS;
      ctx.fillText(trunc(ctx, features[i], W - textX - MARGIN), textX, fy + 1);
    }

    return y + features.length * rowH;
  }

  /* ═══════════════════════════════════════════════════════
   *  CTA LINK BAR — gradient pill, 10 mm tall
   *  Content: URL constructed from qrCode
   * ═══════════════════════════════════════════════════════ */
  function drawCTA(ctx, cfg, y) {
    var barH = mm(8);
    var barX = MARGIN + mm(8), barW = W - (MARGIN + mm(8)) * 2;
    var radius = mm(2.5);

    // Shadow for depth
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.12)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 3;

    // Main gradient fill
    var grad = ctx.createLinearGradient(barX, y, barX + barW, y);
    grad.addColorStop(0, T.ctaLeft);
    grad.addColorStop(1, T.ctaRight);
    ctx.fillStyle = grad;
    rr(ctx, barX, y, barW, barH, radius);
    ctx.fill();
    ctx.restore();

    // Gloss highlight — subtle top-half overlay
    ctx.save();
    rr(ctx, barX, y, barW, barH, radius);
    ctx.clip();
    var gloss = ctx.createLinearGradient(barX, y, barX, y + barH);
    gloss.addColorStop(0, 'rgba(255,255,255,0.15)');
    gloss.addColorStop(0.5, 'rgba(255,255,255,0.02)');
    gloss.addColorStop(1, 'rgba(0,0,0,0.05)');
    ctx.fillStyle = gloss;
    ctx.fillRect(barX, y, barW, barH);
    ctx.restore();

    // URL text
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.ctaText;
    var fontSize = Math.round(9 * 300 / 72);
    ctx.font = '600 ' + fontSize + 'px ' + POPPINS;

    // Build URL with https:// prefix
    var ctaText = '';
    if (cfg.ctaUrl) {
      ctaText = cfg.ctaUrl;
    } else {
      var slug = (cfg.orgSlug || cfg.orgName || '').toLowerCase()
        .replace(/[^a-z0-9]+/g, '').substring(0, 20);
      var code = cfg.qrCode || '';
      if (slug && code) {
        ctaText = 'https://' + slug + '.kodspot.com/' + code;
      } else if (code) {
        ctaText = 'https://kodspot.com/' + code;
      } else {
        ctaText = 'Scan QR Code';
      }
    }

    ctx.fillText(trunc(ctx, ctaText, barW - mm(4)), CX, y + barH / 2 + 1);

    return y + barH + mm(2);
  }

  /* ═══════════════════════════════════════════════════════
   *  FOOTER — "Powered by Kodspot", 6pt
   * ═══════════════════════════════════════════════════════ */
  function drawFooter(ctx) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.footerColor;
    ctx.font = '400 ' + Math.round(6 * 300 / 72) + 'px ' + POPPINS;
    ctx.fillText('Powered by Kodspot', CX, H - mm(3.5));
  }

  /* ═══════════════════════════════════════════════════════
   *  MAIN — generateCard
   *
   *  Layout grid (Y positions calculated sequentially):
   *
   *  Y     Section
   *  ──────────────────────────────────────
   *   59   Header start (margin 5 mm)
   *  ~295  Diamond divider
   *  ~318  Title bar
   *  ~500  QR container
   * ~1268  QR labels
   * ~1334  Features (3 rows)
   * ~1520  CTA pill
   * ~1660  Footer
   * ──────────────────────────────────────
   * ═══════════════════════════════════════════════════════ */
  async function generateCard(cfg) {
    if (!cfg.qrSvg) return null;
    T = THEMES[cfg.theme] || THEMES.cleanBlue;

    // Load fonts first
    await ensureFonts();

    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');

    // 1. Background + outer border
    drawOuterBorder(ctx);

    // 2. Decorative swoosh lines
    drawSwoosh(ctx);

    // 3. Header (logo + name + subtitle)
    var y = await drawHeader(ctx, cfg);

    // 4. Tight transition to title
    y += mm(1);

    // 5. Title bar
    y = drawTitleBar(ctx, cfg.serviceTitle, y);

    // 6. QR code block
    y = await drawQR(ctx, cfg.qrSvg, y);
    y += mm(2);

    // 7. QR labels
    y = drawQRLabels(ctx, y);

    // 8. Features / instructions
    var features = cfg.features || [
      'Request cleaning',
      'Report an issue',
      'Request assistance'
    ];
    y = drawFeatures(ctx, features, y);

    // 9. CTA gradient pill
    y = drawCTA(ctx, cfg, y);

    // 10. Footer
    drawFooter(ctx);

    return new Promise(function (ok) { canvas.toBlob(ok, 'image/png', 1.0); });
  }

  /* ── Download ───────────────────────────────────────── */
  function downloadBlob(blob, filename) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }

  /* ── Sheet generation (A4 / A3) ─────────────────────── */
  function generateSheet(blobs, format) {
    var cols = 2, rows = format === 'a3' ? 4 : 2;
    var perPage = cols * rows;
    // Sheets at 300 DPI
    var sheetW = format === 'a3' ? mm(297) : mm(210);
    var sheetH = format === 'a3' ? mm(420) : mm(297);
    var margin = mm(5), gap = mm(3);
    var cellW = Math.floor((sheetW - margin * 2 - gap * (cols - 1)) / cols);
    var cellH = Math.floor((sheetH - margin * 2 - gap * (rows - 1)) / rows);
    var cardAR = W / H;
    var fitW, fitH;
    if (cellW / cellH > cardAR) { fitH = cellH; fitW = Math.floor(fitH * cardAR); }
    else { fitW = cellW; fitH = Math.floor(fitW / cardAR); }
    var pages = Math.ceil(blobs.length / perPage);

    var loads = blobs.map(function (b) {
      return new Promise(function (ok) {
        var url = URL.createObjectURL(b);
        var img = new Image();
        img.onload  = function () { ok({ img: img, url: url }); };
        img.onerror = function () { ok({ img: null, url: url }); };
        img.src = url;
      });
    });

    return Promise.all(loads).then(function (ld) {
      var out = [];
      for (var p = 0; p < pages; p++) {
        var c = document.createElement('canvas');
        c.width = sheetW; c.height = sheetH;
        var sx = c.getContext('2d');
        sx.fillStyle = '#FFFFFF'; sx.fillRect(0, 0, sheetW, sheetH);

        for (var i = 0; i < perPage; i++) {
          var idx = p * perPage + i;
          if (idx >= ld.length || !ld[idx].img) continue;
          var col = i % cols, row = Math.floor(i / cols);
          var x = margin + col * (cellW + gap) + Math.floor((cellW - fitW) / 2);
          var iy = margin + row * (cellH + gap) + Math.floor((cellH - fitH) / 2);
          sx.drawImage(ld[idx].img, x, iy, fitW, fitH);
        }
        out.push(new Promise(function (ok) { c.toBlob(function (b) { ok(b); }, 'image/png', 1.0); }));
      }
      for (var j = 0; j < ld.length; j++) URL.revokeObjectURL(ld[j].url);
      return Promise.all(out);
    });
  }

  return {
    generateCard:  generateCard,
    generateSheet: generateSheet,
    downloadBlob:  downloadBlob,
    safeName:      safeName,
    W: W, H: H, THEMES: THEMES
  };
})();
