/**
 * KODSPOT — Ultra Premium QR Service Card v5
 * A6 (105×148 mm) @ 600 DPI = 2480 × 3508 px
 *
 * Design philosophy: Rich depth, ornamental elegance, hospital-grade authority.
 * Inspired by luxury hospitality print — gradient backgrounds, gold/silver
 * decorative borders, ornamental corner flourishes, prominent QR, bold type.
 */
var HospitalQR = (function () {
  'use strict';

  var W = 2480, H = 3508, CX = W / 2, CY = H / 2;
  var SERIF = 'Georgia, "Playfair Display", "Times New Roman", serif';
  var SANS = '"Segoe UI", "SF Pro Display", Roboto, Arial, sans-serif';
  var MONO = '"SF Mono", "Cascadia Code", Consolas, monospace';

  /* ══════════════════════════════════════════════════════
   *  THEMES — premium palettes
   * ══════════════════════════════════════════════════════ */
  var THEMES = {
    cleanBlue: {
      id: 'cleanBlue', label: 'Hospital Navy',
      // Background gradient (top → bottom)
      bgTop: '#0A2540', bgMid: '#0F3460', bgBot: '#0A2540',
      // Accent / decorative colour (gold/silver)
      accent: '#C9A84C', accentLight: 'rgba(201,168,76,0.35)',
      accentGlow: 'rgba(201,168,76,0.08)',
      // Card inner area
      innerBg: '#FFFFFF', innerBorder: '#C9A84C',
      // QR card
      qrBg: '#FFFFFF', qrBorder: '#B8975A', qrShadow: 'rgba(10,37,64,0.30)',
      // Text
      titleColor: '#C9A84C', titleShadow: 'rgba(0,0,0,0.4)',
      subtitleColor: 'rgba(255,255,255,0.85)',
      orgNameColor: '#FFFFFF',
      featureColor: '#1C3D5A', featureIcon: '#0F3460',
      badgeBg: '#0F3460', badgeText: '#C9A84C', badgeBorder: '#C9A84C',
      roomColor: '#0A2540',
      footerColor: 'rgba(201,168,76,0.40)',
      scanText: '#5A4520',
      swatch: '#0F3460'
    },
    teal: {
      id: 'teal', label: 'Medical Teal',
      bgTop: '#04272D', bgMid: '#0A4D4D', bgBot: '#04272D',
      accent: '#7EC8A0', accentLight: 'rgba(126,200,160,0.30)',
      accentGlow: 'rgba(126,200,160,0.06)',
      innerBg: '#FFFFFF', innerBorder: '#5EAD82',
      qrBg: '#FFFFFF', qrBorder: '#5EAD82', qrShadow: 'rgba(4,39,45,0.25)',
      titleColor: '#7EC8A0', titleShadow: 'rgba(0,0,0,0.35)',
      subtitleColor: 'rgba(255,255,255,0.82)',
      orgNameColor: '#FFFFFF',
      featureColor: '#1A3D30', featureIcon: '#0A4D4D',
      badgeBg: '#0A4D4D', badgeText: '#7EC8A0', badgeBorder: '#5EAD82',
      roomColor: '#04272D',
      footerColor: 'rgba(126,200,160,0.35)',
      scanText: '#2D5E45',
      swatch: '#0A4D4D'
    },
    slate: {
      id: 'slate', label: 'Executive',
      bgTop: '#1A1F2E', bgMid: '#2C3448', bgBot: '#1A1F2E',
      accent: '#B8C4D8', accentLight: 'rgba(184,196,216,0.28)',
      accentGlow: 'rgba(184,196,216,0.06)',
      innerBg: '#FFFFFF', innerBorder: '#8A9AB5',
      qrBg: '#FFFFFF', qrBorder: '#8A9AB5', qrShadow: 'rgba(26,31,46,0.25)',
      titleColor: '#B8C4D8', titleShadow: 'rgba(0,0,0,0.35)',
      subtitleColor: 'rgba(255,255,255,0.80)',
      orgNameColor: '#FFFFFF',
      featureColor: '#2C3448', featureIcon: '#3A4460',
      badgeBg: '#2C3448', badgeText: '#B8C4D8', badgeBorder: '#8A9AB5',
      roomColor: '#1A1F2E',
      footerColor: 'rgba(184,196,216,0.30)',
      scanText: '#3A4460',
      swatch: '#2C3448'
    },
    purple: {
      id: 'purple', label: 'Royal',
      bgTop: '#1A0F30', bgMid: '#2D1B54', bgBot: '#1A0F30',
      accent: '#D4A8FF', accentLight: 'rgba(212,168,255,0.28)',
      accentGlow: 'rgba(212,168,255,0.06)',
      innerBg: '#FFFFFF', innerBorder: '#A87CD4',
      qrBg: '#FFFFFF', qrBorder: '#A87CD4', qrShadow: 'rgba(26,15,48,0.25)',
      titleColor: '#D4A8FF', titleShadow: 'rgba(0,0,0,0.35)',
      subtitleColor: 'rgba(255,255,255,0.82)',
      orgNameColor: '#FFFFFF',
      featureColor: '#2D1B54', featureIcon: '#4A3070',
      badgeBg: '#2D1B54', badgeText: '#D4A8FF', badgeBorder: '#A87CD4',
      roomColor: '#1A0F30',
      footerColor: 'rgba(212,168,255,0.30)',
      scanText: '#4A2D70',
      swatch: '#2D1B54'
    },
    warm: {
      id: 'warm', label: 'Luxury Warm',
      bgTop: '#2A1810', bgMid: '#4A2C1A', bgBot: '#2A1810',
      accent: '#D4A054', accentLight: 'rgba(212,160,84,0.30)',
      accentGlow: 'rgba(212,160,84,0.06)',
      innerBg: '#FFFFFF', innerBorder: '#B8853C',
      qrBg: '#FFFFFF', qrBorder: '#B8853C', qrShadow: 'rgba(42,24,16,0.25)',
      titleColor: '#D4A054', titleShadow: 'rgba(0,0,0,0.35)',
      subtitleColor: 'rgba(255,255,255,0.82)',
      orgNameColor: '#FFFFFF',
      featureColor: '#3D2A1A', featureIcon: '#5A3D22',
      badgeBg: '#4A2C1A', badgeText: '#D4A054', badgeBorder: '#B8853C',
      roomColor: '#2A1810',
      footerColor: 'rgba(212,160,84,0.35)',
      scanText: '#5A3D22',
      swatch: '#4A2C1A'
    },
    emerald: {
      id: 'emerald', label: 'Emerald',
      bgTop: '#0A2818', bgMid: '#14482A', bgBot: '#0A2818',
      accent: '#6DD4A0', accentLight: 'rgba(109,212,160,0.28)',
      accentGlow: 'rgba(109,212,160,0.06)',
      innerBg: '#FFFFFF', innerBorder: '#4DA87A',
      qrBg: '#FFFFFF', qrBorder: '#4DA87A', qrShadow: 'rgba(10,40,24,0.25)',
      titleColor: '#6DD4A0', titleShadow: 'rgba(0,0,0,0.35)',
      subtitleColor: 'rgba(255,255,255,0.82)',
      orgNameColor: '#FFFFFF',
      featureColor: '#143822', featureIcon: '#1A5030',
      badgeBg: '#14482A', badgeText: '#6DD4A0', badgeBorder: '#4DA87A',
      roomColor: '#0A2818',
      footerColor: 'rgba(109,212,160,0.30)',
      scanText: '#1A5030',
      swatch: '#14482A'
    }
  };

  var T = THEMES.cleanBlue;

  /* ── Primitive helpers ──────────────────────────────── */
  function rr(ctx, x, y, w, h, r) {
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
      var i = new Image(); i.crossOrigin = 'anonymous';
      i.onload = function () { ok(i); };
      i.onerror = function () { ok(null); };
      i.src = src;
    });
  }

  function loadQrImage(svg) {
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

  /* ══════════════════════════════════════════════════════
   *  LAYER 1 — Rich gradient background
   * ══════════════════════════════════════════════════════ */
  function drawBackground(ctx) {
    // Main vertical gradient
    var g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, T.bgTop);
    g.addColorStop(0.35, T.bgMid);
    g.addColorStop(0.65, T.bgMid);
    g.addColorStop(1, T.bgBot);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Subtle radial glow in centre
    var rg = ctx.createRadialGradient(CX, CY * 0.65, 100, CX, CY * 0.65, W * 0.7);
    rg.addColorStop(0, T.accentGlow);
    rg.addColorStop(1, 'transparent');
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, W, H);
  }

  /* ══════════════════════════════════════════════════════
   *  LAYER 2 — Ornamental border system
   *  Triple border: outer thin, middle gap, inner decorative
   * ══════════════════════════════════════════════════════ */
  function drawBorders(ctx) {
    var M = 48; // margin

    // ── Outer border ──
    ctx.strokeStyle = T.accent; ctx.lineWidth = 4; ctx.globalAlpha = 0.6;
    rr(ctx, M, M, W - M * 2, H - M * 2, 20); ctx.stroke();
    ctx.globalAlpha = 1;

    // ── Inner border (thicker, main frame) ──
    var M2 = 78;
    ctx.strokeStyle = T.accent; ctx.lineWidth = 6;
    rr(ctx, M2, M2, W - M2 * 2, H - M2 * 2, 14); ctx.stroke();

    // ── Corner ornaments at inner border ──
    drawCornerOrnament(ctx, M2, M2, 1, 1);                         // Top-left
    drawCornerOrnament(ctx, W - M2, M2, -1, 1);                    // Top-right
    drawCornerOrnament(ctx, M2, H - M2, 1, -1);                    // Bottom-left
    drawCornerOrnament(ctx, W - M2, H - M2, -1, -1);               // Bottom-right
  }

  /* Ornamental corner flourish — scrollwork curves */
  function drawCornerOrnament(ctx, ox, oy, sx, sy) {
    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(sx, sy);
    ctx.strokeStyle = T.accent; ctx.lineWidth = 5;
    ctx.lineCap = 'round';

    // Main scroll curve
    ctx.beginPath();
    ctx.moveTo(0, 60);
    ctx.quadraticCurveTo(12, 30, 40, 18);
    ctx.quadraticCurveTo(65, 8, 80, 20);
    ctx.quadraticCurveTo(95, 32, 78, 50);
    ctx.quadraticCurveTo(65, 62, 50, 52);
    ctx.quadraticCurveTo(38, 44, 45, 34);
    ctx.stroke();

    // Secondary scroll
    ctx.beginPath();
    ctx.moveTo(60, 0);
    ctx.quadraticCurveTo(30, 12, 18, 40);
    ctx.quadraticCurveTo(8, 65, 20, 80);
    ctx.quadraticCurveTo(32, 95, 50, 78);
    ctx.quadraticCurveTo(62, 65, 52, 50);
    ctx.quadraticCurveTo(44, 38, 34, 45);
    ctx.stroke();

    // Small decorative dots
    ctx.fillStyle = T.accent;
    ctx.beginPath(); ctx.arc(88, 12, 5, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(12, 88, 5, 0, Math.PI * 2); ctx.fill();

    // Leaf accent
    ctx.lineWidth = 3; ctx.globalAlpha = 0.5;
    ctx.beginPath();
    ctx.moveTo(92, 28);
    ctx.quadraticCurveTo(110, 10, 120, 25);
    ctx.quadraticCurveTo(110, 35, 92, 28);
    ctx.stroke(); ctx.fill();

    ctx.beginPath();
    ctx.moveTo(28, 92);
    ctx.quadraticCurveTo(10, 110, 25, 120);
    ctx.quadraticCurveTo(35, 110, 28, 92);
    ctx.stroke(); ctx.fill();
    ctx.globalAlpha = 1;

    ctx.restore();
  }

  /* ══════════════════════════════════════════════════════
   *  LAYER 3 — Organisation logo + name (top banner area)
   * ══════════════════════════════════════════════════════ */
  async function drawOrgBanner(ctx, cfg) {
    var y = 150;

    // ── Logo ──
    var logoSize = 180;
    if (cfg.logoUrl) {
      var logoImg = await loadImg(cfg.logoUrl);
      if (logoImg) {
        // White circle backing
        ctx.fillStyle = 'rgba(255,255,255,0.95)';
        ctx.beginPath(); ctx.arc(CX, y + logoSize / 2, logoSize / 2 + 10, 0, Math.PI * 2); ctx.fill();
        // Gold ring
        ctx.strokeStyle = T.accent; ctx.lineWidth = 4;
        ctx.beginPath(); ctx.arc(CX, y + logoSize / 2, logoSize / 2 + 12, 0, Math.PI * 2); ctx.stroke();

        // Draw logo preserving aspect ratio
        var lw = logoImg.naturalWidth || logoImg.width;
        var lh = logoImg.naturalHeight || logoImg.height;
        var scale = Math.min(logoSize / lw, logoSize / lh) * 0.82;
        var dw = lw * scale, dh = lh * scale;
        ctx.save();
        ctx.beginPath(); ctx.arc(CX, y + logoSize / 2, logoSize / 2, 0, Math.PI * 2); ctx.clip();
        ctx.drawImage(logoImg, CX - dw / 2, y + (logoSize - dh) / 2, dw, dh);
        ctx.restore();
        y += logoSize + 30;
      }
    }

    // ── Org name — elegant serif ──
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.orgNameColor;
    ctx.font = 'italic 72px ' + SERIF;
    ctx.fillText(trunc(ctx, cfg.orgName || 'Organisation', W - 400), CX, y);
    y += 40;

    // ── Decorative diamond divider ──
    drawAccentDivider(ctx, y, 300);
    y += 45;

    // ── Org type label ──
    var typeLabels = { HOTEL: 'Hotel', HOSPITAL: 'Hospital', HOSTEL: 'Hostel', OFFICE: 'Office', OTHER: '' };
    var typeLabel = typeLabels[cfg.orgType] || '';
    if (typeLabel) {
      ctx.fillStyle = T.subtitleColor;
      ctx.font = '500 44px ' + SANS;
      ctx.fillText('\u25C6  ' + typeLabel + '  \u25C6', CX, y);
      y += 55;
    }

    return y;
  }

  /* ══════════════════════════════════════════════════════
   *  LAYER 4 — Service title (massive, gold/accent)
   * ══════════════════════════════════════════════════════ */
  function drawServiceTitle(ctx, title, y) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';

    // Shadow
    ctx.save();
    ctx.shadowColor = T.titleShadow; ctx.shadowBlur = 20; ctx.shadowOffsetY = 6;
    ctx.fillStyle = T.titleColor;
    ctx.font = 'bold 140px ' + SERIF;
    ctx.fillText(trunc(ctx, (title || 'HOUSEKEEPING').toUpperCase(), W - 350), CX, y);
    ctx.restore();

    // Decorative underline
    y += 70;
    drawAccentDivider(ctx, y, 600);

    return y + 55;
  }

  /* ══════════════════════════════════════════════════════
   *  LAYER 5 — QR code in elegant white card frame
   * ══════════════════════════════════════════════════════ */
  async function drawQRSection(ctx, qrSvg, y) {
    var QSZ = 1000;
    var framePad = 70;
    var frameW = QSZ + framePad * 2;
    var frameH = frameW;
    var fx = (W - frameW) / 2, fy = y;

    // ── Drop shadow ──
    ctx.save();
    ctx.shadowColor = T.qrShadow; ctx.shadowBlur = 60; ctx.shadowOffsetY = 16;
    ctx.fillStyle = T.qrBg;
    rr(ctx, fx, fy, frameW, frameH, 24); ctx.fill();
    ctx.restore();

    // ── Gold/accent border around QR frame ──
    ctx.strokeStyle = T.qrBorder; ctx.lineWidth = 5;
    rr(ctx, fx, fy, frameW, frameH, 24); ctx.stroke();

    // ── Inner subtle border ──
    ctx.strokeStyle = T.qrBorder; ctx.lineWidth = 1.5; ctx.globalAlpha = 0.4;
    rr(ctx, fx + 14, fy + 14, frameW - 28, frameH - 28, 16); ctx.stroke();
    ctx.globalAlpha = 1;

    // ── QR code image ──
    var qrImg = await loadQrImage(qrSvg);
    if (qrImg) {
      ctx.drawImage(qrImg, fx + framePad, fy + framePad, QSZ, QSZ);
    }

    // ── "Scan to Request Service" below QR frame ──
    var labelY = fy + frameH + 55;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.subtitleColor;
    ctx.font = 'bold 58px ' + SANS;
    ctx.fillText('Scan  \u2192  Request Service', CX, labelY);

    return labelY + 55;
  }

  /* ══════════════════════════════════════════════════════
   *  LAYER 6 — Feature list (inside white inner card)
   * ══════════════════════════════════════════════════════ */
  function drawFeatureSection(ctx, features, y) {
    var cardPad = 140;
    var cardW = W - cardPad * 2;
    var itemH = 120;
    var cardH = features.length * itemH + 60;
    var cx = cardPad, cy = y;

    // White card background
    ctx.fillStyle = T.innerBg; ctx.globalAlpha = 0.92;
    rr(ctx, cx, cy, cardW, cardH, 24); ctx.fill();
    ctx.globalAlpha = 1;

    // Card border
    ctx.strokeStyle = T.innerBorder; ctx.lineWidth = 3;
    rr(ctx, cx, cy, cardW, cardH, 24); ctx.stroke();

    // Features
    var startY = cy + 50;
    for (var i = 0; i < features.length; i++) {
      var fy = startY + i * itemH;
      var iconX = cx + 70;

      // Numbered circle
      ctx.fillStyle = T.featureIcon;
      ctx.beginPath(); ctx.arc(iconX, fy + 10, 28, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 34px ' + SANS;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), iconX, fy + 11);

      // Feature text — large & readable
      ctx.textAlign = 'left';
      ctx.fillStyle = T.featureColor;
      ctx.font = '600 68px ' + SANS;
      ctx.fillText(trunc(ctx, features[i], cardW - 200), iconX + 55, fy + 12);

      // Separator line (except last)
      if (i < features.length - 1) {
        ctx.strokeStyle = T.innerBorder; ctx.lineWidth = 1; ctx.globalAlpha = 0.3;
        ctx.beginPath();
        ctx.moveTo(iconX + 55, fy + itemH / 2 + 20);
        ctx.lineTo(cx + cardW - 70, fy + itemH / 2 + 20);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    return cy + cardH + 40;
  }

  /* ══════════════════════════════════════════════════════
   *  LAYER 7 — Room badge (premium pill on dark bg)
   * ══════════════════════════════════════════════════════ */
  function drawRoomBadge(ctx, name, code, y) {
    // Room name in accent-bordered pill
    ctx.font = 'bold 90px ' + SERIF;
    var nameText = trunc(ctx, name, W - 500);
    var tw = ctx.measureText(nameText).width;
    var pw = tw + 160, ph = 120;
    var px = (W - pw) / 2, py = y;

    // Pill background
    ctx.fillStyle = T.badgeBg;
    rr(ctx, px, py, pw, ph, ph / 2); ctx.fill();
    // Pill border
    ctx.strokeStyle = T.badgeBorder; ctx.lineWidth = 4;
    rr(ctx, px, py, pw, ph, ph / 2); ctx.stroke();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.badgeText;
    ctx.fillText(nameText, CX, py + ph / 2 + 2);
    y = py + ph + 28;

    // QR code text
    if (code) {
      ctx.fillStyle = T.subtitleColor; ctx.globalAlpha = 0.55;
      ctx.font = '600 48px ' + MONO;
      ctx.fillText(code, CX, y);
      ctx.globalAlpha = 1;
      y += 55;
    }

    return y;
  }

  /* ══════════════════════════════════════════════════════
   *  LAYER 8 — Footer branding (tiny, elegant)
   * ══════════════════════════════════════════════════════ */
  function drawFooter(ctx) {
    // Small decorative line
    ctx.strokeStyle = T.accent; ctx.lineWidth = 2; ctx.globalAlpha = 0.25;
    ctx.beginPath(); ctx.moveTo(CX - 200, H - 120); ctx.lineTo(CX + 200, H - 120); ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.footerColor;
    ctx.font = '400 30px ' + SANS;
    ctx.fillText('Powered by Kodspot', CX, H - 80);
  }

  /* ── Accent divider (line — diamond — line) ─────────── */
  function drawAccentDivider(ctx, y, w) {
    var lx = CX - w / 2, rx = CX + w / 2;
    ctx.strokeStyle = T.accent; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(lx, y); ctx.lineTo(CX - 14, y); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(CX + 14, y); ctx.lineTo(rx, y); ctx.stroke();

    ctx.fillStyle = T.accent;
    ctx.beginPath();
    ctx.moveTo(CX, y - 10); ctx.lineTo(CX + 10, y); ctx.lineTo(CX, y + 10); ctx.lineTo(CX - 10, y);
    ctx.closePath(); ctx.fill();
  }

  /* ══════════════════════════════════════════════════════
   *  SERVICE ICON — large line-art (hospital vs cleaning)
   * ══════════════════════════════════════════════════════ */
  function drawServiceIcon(ctx, title, y) {
    var SZ = 200;
    ctx.save();
    ctx.translate(CX, y + SZ / 2);
    ctx.strokeStyle = T.accent; ctx.fillStyle = T.accent;
    ctx.lineWidth = 8; ctx.lineCap = 'round'; ctx.lineJoin = 'round';

    var t = (title || '').toLowerCase();
    if (t.indexOf('hygiene') >= 0 || t.indexOf('nursing') >= 0 || t.indexOf('floor') >= 0) {
      iconShield(ctx);
    } else {
      iconMop(ctx);
    }
    ctx.restore();
    return y + SZ + 10;
  }

  function iconMop(ctx) {
    var s = 1.3;
    // Bucket
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(-42 * s, -5 * s); ctx.lineTo(-35 * s, 48 * s);
    ctx.quadraticCurveTo(0, 60 * s, 35 * s, 48 * s);
    ctx.lineTo(42 * s, -5 * s); ctx.closePath(); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, -5 * s, 30 * s, Math.PI, 0); ctx.stroke();
    // Water
    ctx.globalAlpha = 0.12;
    ctx.beginPath();
    ctx.moveTo(-38 * s, 16 * s);
    ctx.quadraticCurveTo(0, 30 * s, 38 * s, 16 * s);
    ctx.lineTo(35 * s, 48 * s);
    ctx.quadraticCurveTo(0, 60 * s, -35 * s, 48 * s);
    ctx.closePath(); ctx.fill();
    ctx.globalAlpha = 1;
    // Mop handle
    ctx.lineWidth = 10;
    ctx.beginPath(); ctx.moveTo(18 * s, -10 * s); ctx.lineTo(62 * s, -68 * s); ctx.stroke();
    // Mop strands
    ctx.lineWidth = 4;
    for (var i = -2; i <= 2; i++) {
      ctx.beginPath();
      ctx.moveTo((18 + i * 7) * s, -10 * s);
      ctx.quadraticCurveTo((14 + i * 8) * s, 10 * s, (10 + i * 9) * s, 18 * s);
      ctx.stroke();
    }
    // Sparkles
    drawStar4(ctx, -58 * s, -42 * s, 12 * s);
    drawStar4(ctx, 55 * s, -22 * s, 10 * s);
  }

  function iconShield(ctx) {
    var s = 1.3;
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(0, -68 * s);
    ctx.quadraticCurveTo(58 * s, -62 * s, 58 * s, -8 * s);
    ctx.quadraticCurveTo(58 * s, 42 * s, 0, 68 * s);
    ctx.quadraticCurveTo(-58 * s, 42 * s, -58 * s, -8 * s);
    ctx.quadraticCurveTo(-58 * s, -62 * s, 0, -68 * s);
    ctx.stroke();
    // Cross
    ctx.lineWidth = 14;
    ctx.beginPath(); ctx.moveTo(0, -30 * s); ctx.lineTo(0, 30 * s); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(-30 * s, 0); ctx.lineTo(30 * s, 0); ctx.stroke();
    drawStar4(ctx, -50 * s, -54 * s, 10 * s);
    drawStar4(ctx, 52 * s, -46 * s, 8 * s);
  }

  function drawStar4(ctx, cx, cy, r) {
    ctx.save(); ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy); ctx.stroke();
    var d = r * 0.5;
    ctx.beginPath(); ctx.moveTo(cx - d, cy - d); ctx.lineTo(cx + d, cy + d); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx + d, cy - d); ctx.lineTo(cx - d, cy + d); ctx.stroke();
    ctx.restore();
  }

  /* ══════════════════════════════════════════════════════
   *  MAIN — generateCard
   * ══════════════════════════════════════════════════════ */
  async function generateCard(cfg) {
    if (!cfg.qrSvg) return null;
    T = THEMES[cfg.theme] || THEMES.cleanBlue;

    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');

    // 1. Rich gradient background
    drawBackground(ctx);

    // 2. Ornamental borders + corner flourishes
    drawBorders(ctx);

    // 3. Org banner (logo + name + type)
    var y = await drawOrgBanner(ctx, cfg);

    // 4. Service icon
    y = drawServiceIcon(ctx, cfg.serviceTitle, y);

    // 5. Service title (large gold text)
    y = drawServiceTitle(ctx, cfg.serviceTitle, y);

    // 6. QR code in elegant white frame
    y = await drawQRSection(ctx, cfg.qrSvg, y);

    // 7. Features in white card
    var features = cfg.features || [
      'Raise a cleaning request',
      'Report a concern',
      'Get quick assistance'
    ];
    y = drawFeatureSection(ctx, features, y);

    // 8. Room badge
    drawRoomBadge(ctx, cfg.locationName || 'Room', cfg.qrCode, y);

    // 9. Footer
    drawFooter(ctx);

    return new Promise(function (ok) { canvas.toBlob(ok, 'image/png', 1.0); });
  }

  /* ── Download helper ────────────────────────────────── */
  function downloadBlob(blob, filename) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }

  /* ── Sheet generation (A4/A3) ───────────────────────── */
  function generateSheet(blobs, format) {
    var cols = 2, rows = format === 'a3' ? 4 : 2;
    var perPage = cols * rows;
    var sheetW = format === 'a3' ? 3508 : 2480;
    var sheetH = format === 'a3' ? 4961 : 3508;
    var margin = 40, gap = 30;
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
        img.onload = function () { ok({ img: img, url: url }); };
        img.onerror = function () { ok({ img: null, url: url }); };
        img.src = url;
      });
    });

    return Promise.all(loads).then(function (ld) {
      var out = [];
      for (var p = 0; p < pages; p++) {
        var c = document.createElement('canvas');
        c.width = sheetW; c.height = sheetH;
        var cx = c.getContext('2d');
        cx.fillStyle = '#FFFFFF'; cx.fillRect(0, 0, sheetW, sheetH);

        for (var i = 0; i < perPage; i++) {
          var idx = p * perPage + i;
          if (idx >= ld.length || !ld[idx].img) continue;
          var col = i % cols, row = Math.floor(i / cols);
          var x = margin + col * (cellW + gap) + Math.floor((cellW - fitW) / 2);
          var y = margin + row * (cellH + gap) + Math.floor((cellH - fitH) / 2);
          cx.drawImage(ld[idx].img, x, y, fitW, fitH);
        }
        out.push(new Promise(function (ok) { c.toBlob(function (b) { ok(b); }, 'image/png', 1.0); }));
      }
      for (var j = 0; j < ld.length; j++) URL.revokeObjectURL(ld[j].url);
      return Promise.all(out);
    });
  }

  return {
    generateCard: generateCard,
    generateSheet: generateSheet,
    downloadBlob: downloadBlob,
    safeName: safeName,
    W: W, H: H, THEMES: THEMES
  };
})();
