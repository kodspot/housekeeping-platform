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
  var QR_CONTAINER = mm(70);  // ~827 px — QR is dominant focal point
  var QR_INNER     = mm(69);  // ~815 px (0.5mm padding — SVG has own quiet zone)
  var QR_PAD       = Math.round((QR_CONTAINER - QR_INNER) / 2);

  /* ── Spacing tokens (consistent across entire card) ── */
  var XS = mm(1);   // 12 px — tight transitions
  var SM = mm(2);   // 24 px — related elements
  var MD = mm(3);   // 35 px — section breaks
  var LG = mm(5);   // 59 px — major sections

  /* ═══════════════════════════════════════════════════════
   *  OUTER BORDER — 1.5 px, #BFD8E2, radius 10 px
   * ═══════════════════════════════════════════════════════ */
  function drawOuterBorder(ctx) {
    ctx.fillStyle = T.cardBg;
    ctx.fillRect(0, 0, W, H);

    // Paper-edge border — very subtle, not a frame
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.04)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;
    ctx.strokeStyle = T.borderStroke;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 2;
    rr(ctx, 10, 10, W - 20, H - 20, 14);
    ctx.stroke();
    ctx.restore();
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
    var HY = MARGIN + XS;             // safe margin + tight offset
    var logoD = mm(15);               // 15 mm — recedes behind QR
    var logoR = logoD / 2;
    var logoX = MARGIN + MD;          // left edge of circle
    var logoCX = logoX + logoR;
    var logoCY = HY + logoR;

    /* ── Logo circle with soft shadow ── */
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.06)';
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 1;
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath(); ctx.arc(logoCX, logoCY, logoR + 2, 0, Math.PI * 2); ctx.fill();
    ctx.restore();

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
    var textX = logoX + logoD + SM;       // SM gap between logo and text
    var nameY = logoCY - mm(2);           // visually balanced to logo centre
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.textDark;
    ctx.font = '600 ' + Math.round(12 * 300 / 72) + 'px ' + POPPINS;
    var maxNameW = W - textX - MARGIN;
    ctx.fillText(trunc(ctx, (cfg.orgName || 'ORGANISATION').toUpperCase(), maxNameW), textX, nameY);

    /* ── Subtitle ── */
    ctx.fillStyle = T.subtext;
    ctx.font = '400 ' + Math.round(8 * 300 / 72) + 'px ' + POPPINS;
    var subText = (cfg.serviceTitle || 'HOUSEKEEPING') + ' SERVICES';
    ctx.fillText(trunc(ctx, subText.toUpperCase(), maxNameW), textX, nameY + mm(3.5));

    return HY + logoD;  // clean return — no trailing gap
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
    var barH = mm(9);
    var barX = MARGIN, barW = W - MARGIN * 2;

    // Very light wash — hospital label, not a block
    var grad = ctx.createLinearGradient(barX, y, barX, y + barH);
    grad.addColorStop(0, T.titleBarBg);
    grad.addColorStop(1, T.cardBg);
    ctx.fillStyle = grad;
    rr(ctx, barX, y, barW, barH, 6);
    ctx.fill();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.textDark;
    ctx.globalAlpha = 0.83;           // recedes behind QR but holds on print
    var fontSize = Math.round(17 * 300 / 72);
    ctx.font = '700 ' + fontSize + 'px ' + PLAYFAIR;
    var label = (title || 'HOUSEKEEPING').toUpperCase();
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
    ctx.globalAlpha = 1.0;

    return y + barH;  // clean return — no trailing gap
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

    // Soft shadow — defines the container, not the border
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.05)';
    ctx.shadowBlur = 12;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 3;
    ctx.fillStyle = '#F9FBFC';   // near-page — natural, not boxed
    rr(ctx, bx, by, boxW, boxH, 10);
    ctx.fill();
    ctx.restore();

    // Border at 20% opacity — barely visible
    ctx.globalAlpha = 0.20;
    ctx.strokeStyle = T.secondary;
    ctx.lineWidth = 1;
    rr(ctx, bx, by, boxW, boxH, 10);
    ctx.stroke();
    ctx.globalAlpha = 1.0;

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
  function drawQRLabels(ctx, y, cfg) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';

    // Primary label — strong, dark
    ctx.fillStyle = T.textDark;
    ctx.font = '500 ' + Math.round(9 * 300 / 72) + 'px ' + POPPINS;
    var label1 = (cfg && cfg.qrLabel) || 'Scan to Request Cleaning Service';
    ctx.fillText(trunc(ctx, label1, W - MARGIN * 4), CX, y);
    y += mm(3.5);  // optical: 38px + 29px fonts need >SM to avoid overlap

    // Secondary label — lighter (65% opacity)
    ctx.globalAlpha = 0.65;
    ctx.fillStyle = T.textDark;
    ctx.font = '400 ' + Math.round(7 * 300 / 72) + 'px ' + POPPINS;
    var label2 = (cfg && cfg.qrSublabel) || 'Available 24\u00D77 for your comfort';
    ctx.fillText(trunc(ctx, label2, W - MARGIN * 4), CX, y);
    ctx.globalAlpha = 1.0;

    return y;  // clean return — no trailing gap
  }

  /* ═══════════════════════════════════════════════════════
   *  INSTRUCTION LIST — numbered circles + left-aligned text
   *  Icon circle: 6 mm diameter, fill #2F6F7E, white number
   *  Text: Poppins Medium 10 pt
   * ═══════════════════════════════════════════════════════ */
  function drawFeatures(ctx, features, y) {
    var dotR = mm(2);                 // 4 mm diameter bullet — visible on print
    var indent = MARGIN + mm(9);      // left indent for dot centre
    var textX = indent + mm(3.5);     // text after dot
    var rowH = mm(7);                 // breathing room between feature rows
    var fontSize = Math.round(9.5 * 300 / 72);

    for (var i = 0; i < features.length; i++) {
      var fy = y + i * rowH;

      // Bullet dot — accent, vertically centred with text
      ctx.fillStyle = T.accent;
      ctx.globalAlpha = 0.65;
      ctx.beginPath(); ctx.arc(indent, fy, dotR, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1.0;

      // Feature text — clear hierarchy (85% for print readability)
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = T.textDark;
      ctx.font = '400 ' + fontSize + 'px ' + POPPINS;
      ctx.fillText(trunc(ctx, features[i], W - textX - MARGIN), textX, fy);
      ctx.globalAlpha = 1.0;
    }

    return y + features.length * rowH;  // clean return
  }

  /* ═══════════════════════════════════════════════════════
   *  CTA LINK BAR — gradient pill, 10 mm tall
   *  Content: URL constructed from qrCode
   * ═══════════════════════════════════════════════════════ */
  function drawCTA(ctx, cfg, y) {
    var barH = mm(6.5);
    var barX = MARGIN + mm(8), barW = W - (MARGIN + mm(8)) * 2;
    var radius = mm(1.6);

    // Subtle shadow — printed strip feel
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.06)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;

    // Near-flat gradient (very subtle tonal shift)
    var grad = ctx.createLinearGradient(barX, y, barX + barW, y);
    grad.addColorStop(0, T.ctaLeft);
    grad.addColorStop(1, T.ctaRight);
    ctx.fillStyle = grad;
    rr(ctx, barX, y, barW, barH, radius);
    ctx.fill();
    ctx.restore();

    // URL text
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.ctaText;
    var fontSize = Math.round(8.5 * 300 / 72);
    ctx.font = '500 ' + fontSize + 'px ' + POPPINS;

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

    return y + barH;  // clean return — no trailing gap
  }

  /* ═══════════════════════════════════════════════════════
   *  FOOTER — "Powered by Kodspot", 6pt
   * ═══════════════════════════════════════════════════════ */
  function drawFooter(ctx) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.footerColor;
    ctx.font = '400 ' + Math.round(6 * 300 / 72) + 'px ' + POPPINS;
    ctx.fillText('Powered by Kodspot', CX, H - MD);
  }

  /* ═══════════════════════════════════════════════════════
   *  MAIN — generateCard
   *
   *  Layout grid (Y positions calculated sequentially):
   *
   *  Y     Section            Token / Note
   *  ──────────────────────────────────────────────
   *   71   Header start        MARGIN+XS
   *  248   Header end           (HY+logoD)
   *  260   Title bar            +XS
   *  366   Title end            (y+mm(9))
   *  378   QR start             +XS
   * 1205   QR end               (y+mm(70))
   * 1229   Label 1              +SM
   * 1270   Label 2              +mm(3.5)
   * 1311   Features start       +mm(3.5)
   * 1542   Features end         (3×mm(6.5))
   * 1589   CTA start            centred in remaining space
   * 1666   CTA end              (y+mm(6.5))
   * 1713   Footer               H-MD
   *        Gap above CTA: ~47px = Gap below CTA: ~47px
   * ──────────────────────────────────────────────
   * ═══════════════════════════════════════════════════════ */
  async function generateCard(cfg) {
    if (!cfg.qrSvg) return null;
    T = THEMES[cfg.theme] || THEMES.cleanBlue;

    // Load fonts first
    await ensureFonts();

    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d', { alpha: false });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // 1. Background + outer border
    drawOuterBorder(ctx);

    // 2. Decorative swoosh lines
    drawSwoosh(ctx);

    // 3. Header (logo + name + subtitle)
    var y = await drawHeader(ctx, cfg);

    // 4. XS gap → title bar
    y += XS;
    y = drawTitleBar(ctx, cfg.serviceTitle, y);

    // 5. XS gap → QR block
    y += XS;
    y = await drawQR(ctx, cfg.qrSvg, y);

    // 6. Breathing room under QR → labels
    y += SM;
    y = drawQRLabels(ctx, y, cfg);

    // 7. Section break → features (must be larger than label-to-label gap)
    y += mm(5);
    var features = cfg.features || [
      'Request cleaning',
      'Report an issue',
      'Request assistance'
    ];
    y = drawFeatures(ctx, features, y);

    // 8. Tight gap → CTA (attached to features)
    y += mm(1.2);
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
    // A4 portrait: 2×2 = 4 cards  |  A3 landscape: 4×2 = 8 cards
    var isA3 = format === 'a3';
    var cols = isA3 ? 4 : 2, rows = 2;
    var perPage = cols * rows;
    // Sheets at 300 DPI — A3 landscape (420×297), A4 portrait (210×297)
    var sheetW = isA3 ? mm(420) : mm(210);
    var sheetH = mm(297);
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
