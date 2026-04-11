/**
 * KODSPOT — Premium QR Service Card v6
 * A6 (105 × 148 mm) @ 600 DPI  =  2480 × 3508 px
 *
 * Design : Light, clean, hospital-appropriate.
 * Layout : Every Y-position is computed so the card fills evenly.
 *
 * ── Vertical budget (px, measured from top) ──────────
 *  100  Header top  (INNER+24)
 *  380  Header bottom (HH 280)  +48 gap  →  428
 *  428  Icon top  (SZ 220)  +16 gap      →  664
 *  664  Title band (H 155)  +28 gap       →  847
 *  855  Divider 1  (+44)                  →  899
 *  899  QR box top (QSZ 1120 + pad 72×2 = 1264)  +38 gap → 2201
 * 2201  Scan label  (+62)                 → 2263
 * 2273  Divider 2  (+44)                  → 2317
 * 2317  Features 3×135  (+16)             → 2738
 * 2746  Divider 3  (+44)                  → 2790
 * 2790  Room badge (140+28+62)            → 3020
 *        ── breathing space 358 px ──
 * 3378  Footer line
 * 3422  Footer text
 * ─────────────────────────────────────────────────────
 */
var HospitalQR = (function () {
  'use strict';

  var W = 2480, H = 3508, CX = W / 2;
  var SERIF = 'Georgia, "Playfair Display", "Times New Roman", serif';
  var SANS  = '"Segoe UI", "SF Pro Display", Roboto, Arial, sans-serif';
  var MONO  = '"SF Mono", "Cascadia Code", Consolas, monospace';

  /* ═══════════════════════════════════════════════════════
   *  THEMES — light, clean, hospital-friendly palettes
   * ═══════════════════════════════════════════════════════ */
  var THEMES = {
    cleanBlue: {
      id: 'cleanBlue', label: 'Hospital Blue',
      cardBg: '#F8F6F1',
      cardBorder: '#1B5E7A',
      cardBorderLight: '#C8D8E2',
      headerBg: '#1B5E7A',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.85)',
      accent: '#1B5E7A',
      accentGold: '#B59650',
      accentLight: 'rgba(27,94,122,0.08)',
      titleColor: '#10374A',
      subtitleColor: '#5A7A8A',
      featureText: '#1C3D50',
      featureNum: '#1B5E7A',
      qrBg: '#FFFFFF',
      qrBorder: '#1B5E7A',
      qrBorderLight: 'rgba(27,94,122,0.20)',
      qrShadow: 'rgba(27,94,122,0.12)',
      badgeBg: '#1B5E7A',
      badgeText: '#FFFFFF',
      badgeBorder: '#14506A',
      footerColor: 'rgba(27,94,122,0.30)',
      scanColor: '#1B5E7A',
      swatch: '#1B5E7A'
    },
    teal: {
      id: 'teal', label: 'Medical Teal',
      cardBg: '#F4F9F6',
      cardBorder: '#0D7356',
      cardBorderLight: '#B8D8CA',
      headerBg: '#0D7356',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.85)',
      accent: '#0D7356',
      accentGold: '#A08540',
      accentLight: 'rgba(13,115,86,0.07)',
      titleColor: '#084030',
      subtitleColor: '#4A8A72',
      featureText: '#0D4A36',
      featureNum: '#0D7356',
      qrBg: '#FFFFFF',
      qrBorder: '#0D7356',
      qrBorderLight: 'rgba(13,115,86,0.18)',
      qrShadow: 'rgba(13,115,86,0.10)',
      badgeBg: '#0D7356',
      badgeText: '#FFFFFF',
      badgeBorder: '#096246',
      footerColor: 'rgba(13,115,86,0.28)',
      scanColor: '#0D7356',
      swatch: '#0D7356'
    },
    slate: {
      id: 'slate', label: 'Professional',
      cardBg: '#F5F6F8',
      cardBorder: '#3A4560',
      cardBorderLight: '#C4CAD5',
      headerBg: '#3A4560',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.82)',
      accent: '#3A4560',
      accentGold: '#9A8A5A',
      accentLight: 'rgba(58,69,96,0.06)',
      titleColor: '#222D42',
      subtitleColor: '#6A7590',
      featureText: '#2A3548',
      featureNum: '#3A4560',
      qrBg: '#FFFFFF',
      qrBorder: '#3A4560',
      qrBorderLight: 'rgba(58,69,96,0.18)',
      qrShadow: 'rgba(58,69,96,0.10)',
      badgeBg: '#3A4560',
      badgeText: '#FFFFFF',
      badgeBorder: '#2C3650',
      footerColor: 'rgba(58,69,96,0.25)',
      scanColor: '#3A4560',
      swatch: '#3A4560'
    },
    purple: {
      id: 'purple', label: 'Royal Purple',
      cardBg: '#F8F5FB',
      cardBorder: '#5B3A90',
      cardBorderLight: '#D0C0E5',
      headerBg: '#5B3A90',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.85)',
      accent: '#5B3A90',
      accentGold: '#A08A50',
      accentLight: 'rgba(91,58,144,0.06)',
      titleColor: '#351E58',
      subtitleColor: '#7A5EA5',
      featureText: '#2E1A48',
      featureNum: '#5B3A90',
      qrBg: '#FFFFFF',
      qrBorder: '#5B3A90',
      qrBorderLight: 'rgba(91,58,144,0.18)',
      qrShadow: 'rgba(91,58,144,0.10)',
      badgeBg: '#5B3A90',
      badgeText: '#FFFFFF',
      badgeBorder: '#4A2E78',
      footerColor: 'rgba(91,58,144,0.25)',
      scanColor: '#5B3A90',
      swatch: '#5B3A90'
    },
    warm: {
      id: 'warm', label: 'Warm Bronze',
      cardBg: '#FAF7F3',
      cardBorder: '#7A5230',
      cardBorderLight: '#D8C4AE',
      headerBg: '#7A5230',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.85)',
      accent: '#7A5230',
      accentGold: '#B89850',
      accentLight: 'rgba(122,82,48,0.06)',
      titleColor: '#4A2E18',
      subtitleColor: '#8A6A4A',
      featureText: '#3E2810',
      featureNum: '#7A5230',
      qrBg: '#FFFFFF',
      qrBorder: '#7A5230',
      qrBorderLight: 'rgba(122,82,48,0.18)',
      qrShadow: 'rgba(122,82,48,0.10)',
      badgeBg: '#7A5230',
      badgeText: '#FFFFFF',
      badgeBorder: '#644226',
      footerColor: 'rgba(122,82,48,0.25)',
      scanColor: '#7A5230',
      swatch: '#7A5230'
    },
    emerald: {
      id: 'emerald', label: 'Emerald',
      cardBg: '#F3F9F5',
      cardBorder: '#1E6B42',
      cardBorderLight: '#B0D4BE',
      headerBg: '#1E6B42',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.85)',
      accent: '#1E6B42',
      accentGold: '#908040',
      accentLight: 'rgba(30,107,66,0.06)',
      titleColor: '#123826',
      subtitleColor: '#4A8A5E',
      featureText: '#143A22',
      featureNum: '#1E6B42',
      qrBg: '#FFFFFF',
      qrBorder: '#1E6B42',
      qrBorderLight: 'rgba(30,107,66,0.18)',
      qrShadow: 'rgba(30,107,66,0.10)',
      badgeBg: '#1E6B42',
      badgeText: '#FFFFFF',
      badgeBorder: '#155232',
      footerColor: 'rgba(30,107,66,0.25)',
      scanColor: '#1E6B42',
      swatch: '#1E6B42'
    }
  };

  var T = THEMES.cleanBlue;

  /* ── Drawing primitives ─────────────────────────────── */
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
   *  BORDER SYSTEM — outer frame + corner ornaments
   * ═══════════════════════════════════════════════════════ */
  var OUTER = 48, INNER = 76;

  function drawCardFrame(ctx) {
    ctx.fillStyle = T.cardBg;
    ctx.fillRect(0, 0, W, H);

    // Outer border
    ctx.strokeStyle = T.cardBorder; ctx.lineWidth = 5;
    rr(ctx, OUTER, OUTER, W - OUTER * 2, H - OUTER * 2, 18); ctx.stroke();

    // Inner border
    ctx.strokeStyle = T.cardBorderLight; ctx.lineWidth = 2;
    rr(ctx, INNER, INNER, W - INNER * 2, H - INNER * 2, 12); ctx.stroke();

    // Corner ornaments
    drawCorner(ctx, OUTER + 8, OUTER + 8, 1, 1);
    drawCorner(ctx, W - OUTER - 8, OUTER + 8, -1, 1);
    drawCorner(ctx, OUTER + 8, H - OUTER - 8, 1, -1);
    drawCorner(ctx, W - OUTER - 8, H - OUTER - 8, -1, -1);
  }

  function drawCorner(ctx, ox, oy, sx, sy) {
    ctx.save();
    ctx.translate(ox, oy); ctx.scale(sx, sy);
    ctx.strokeStyle = T.cardBorder; ctx.fillStyle = T.cardBorder;
    ctx.lineWidth = 4; ctx.lineCap = 'round';

    ctx.beginPath();
    ctx.moveTo(0, 50);
    ctx.quadraticCurveTo(10, 25, 35, 14);
    ctx.quadraticCurveTo(55, 6, 68, 16);
    ctx.quadraticCurveTo(80, 26, 66, 42);
    ctx.quadraticCurveTo(55, 52, 44, 44);
    ctx.quadraticCurveTo(36, 38, 40, 30);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(50, 0);
    ctx.quadraticCurveTo(25, 10, 14, 35);
    ctx.quadraticCurveTo(6, 55, 16, 68);
    ctx.quadraticCurveTo(26, 80, 42, 66);
    ctx.quadraticCurveTo(52, 55, 44, 44);
    ctx.quadraticCurveTo(38, 36, 30, 40);
    ctx.stroke();

    ctx.beginPath(); ctx.arc(76, 8, 4, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(8, 76, 4, 0, Math.PI * 2); ctx.fill();

    ctx.restore();
  }

  /* ═══════════════════════════════════════════════════════
   *  HEADER STRIPE — coloured band, logo + org name
   *  Height: 280 px
   * ═══════════════════════════════════════════════════════ */
  async function drawHeader(ctx, cfg) {
    var HX = INNER + 24, HY = INNER + 24;
    var HW = W - (INNER + 24) * 2, HH = 280;

    ctx.fillStyle = T.headerBg;
    rr(ctx, HX, HY, HW, HH, 16); ctx.fill();

    var logoSz = 160, gap = 34;
    var hasLogo = false, logoImg = null;
    if (cfg.logoUrl) {
      logoImg = await loadImg(cfg.logoUrl);
      if (logoImg) hasLogo = true;
    }

    // Org name
    ctx.font = 'bold 80px ' + SANS;
    var orgText = trunc(ctx, (cfg.orgName || 'Organisation').toUpperCase(), HW - logoSz - gap - 200);
    var orgW = ctx.measureText(orgText).width;

    // Type label
    var typeLabels = { HOTEL: 'Hotel', HOSPITAL: 'Hospital', HOSTEL: 'Hostel', OFFICE: 'Office', OTHER: '' };
    var typeTxt = typeLabels[cfg.orgType] || '';
    ctx.font = '500 46px ' + SANS;
    var typeW = typeTxt ? ctx.measureText(typeTxt).width : 0;

    var groupW = (hasLogo ? logoSz + gap : 0) + Math.max(orgW, typeW);
    var startX = HX + (HW - groupW) / 2;
    var midY = HY + HH / 2;

    // Logo in white circle
    if (hasLogo) {
      var lx = startX, ly = midY - logoSz / 2;
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.beginPath(); ctx.arc(lx + logoSz / 2, midY, logoSz / 2 + 6, 0, Math.PI * 2); ctx.fill();

      var lw = logoImg.naturalWidth || logoImg.width;
      var lh = logoImg.naturalHeight || logoImg.height;
      var sc = Math.min(logoSz / lw, logoSz / lh) * 0.82;
      var dw = lw * sc, dh = lh * sc;
      ctx.save();
      ctx.beginPath(); ctx.arc(lx + logoSz / 2, midY, logoSz / 2, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(logoImg, lx + (logoSz - dw) / 2, ly + (logoSz - dh) / 2, dw, dh);
      ctx.restore();
      startX += logoSz + gap;
    }

    // Org name text
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.headerText;
    ctx.font = 'bold 80px ' + SANS;
    var nameY = typeTxt ? midY - 26 : midY;
    ctx.fillText(orgText, startX, nameY);

    // Type subtitle
    if (typeTxt) {
      ctx.fillStyle = T.headerSub;
      ctx.font = '500 46px ' + SANS;
      ctx.fillText(typeTxt, startX, midY + 34);
    }

    return HY + HH + 48;
  }

  /* ═══════════════════════════════════════════════════════
   *  SERVICE ICON — line-art, centred, 220 px tall
   * ═══════════════════════════════════════════════════════ */
  function drawServiceIcon(ctx, title, y) {
    var SZ = 220;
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
    return y + SZ + 16;
  }

  function iconMop(ctx) {
    var s = 1.5;
    ctx.lineWidth = 8;
    // Bucket
    ctx.beginPath();
    ctx.moveTo(-42 * s, -5 * s); ctx.lineTo(-35 * s, 48 * s);
    ctx.quadraticCurveTo(0, 60 * s, 35 * s, 48 * s);
    ctx.lineTo(42 * s, -5 * s); ctx.closePath(); ctx.stroke();
    // Handle arc
    ctx.beginPath(); ctx.arc(0, -5 * s, 28 * s, Math.PI, 0); ctx.stroke();
    // Water
    ctx.globalAlpha = 0.10;
    ctx.beginPath();
    ctx.moveTo(-38 * s, 16 * s);
    ctx.quadraticCurveTo(0, 30 * s, 38 * s, 16 * s);
    ctx.lineTo(35 * s, 48 * s);
    ctx.quadraticCurveTo(0, 60 * s, -35 * s, 48 * s);
    ctx.closePath(); ctx.fill();
    ctx.globalAlpha = 1;
    // Mop handle
    ctx.lineWidth = 10;
    ctx.beginPath(); ctx.moveTo(16 * s, -10 * s); ctx.lineTo(58 * s, -64 * s); ctx.stroke();
    // Mop strands
    ctx.lineWidth = 5;
    for (var i = -2; i <= 2; i++) {
      ctx.beginPath();
      ctx.moveTo((16 + i * 7) * s, -10 * s);
      ctx.quadraticCurveTo((12 + i * 8) * s, 8 * s, (9 + i * 9) * s, 16 * s);
      ctx.stroke();
    }
    // Sparkles
    star4(ctx, -55 * s, -38 * s, 12 * s);
    star4(ctx, 50 * s, -18 * s, 10 * s);
  }

  function iconShield(ctx) {
    var s = 1.5;
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(0, -64 * s);
    ctx.quadraticCurveTo(55 * s, -58 * s, 55 * s, -8 * s);
    ctx.quadraticCurveTo(55 * s, 40 * s, 0, 64 * s);
    ctx.quadraticCurveTo(-55 * s, 40 * s, -55 * s, -8 * s);
    ctx.quadraticCurveTo(-55 * s, -58 * s, 0, -64 * s);
    ctx.stroke();
    ctx.lineWidth = 14;
    ctx.beginPath(); ctx.moveTo(0, -28 * s); ctx.lineTo(0, 28 * s); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(-28 * s, 0); ctx.lineTo(28 * s, 0); ctx.stroke();
    star4(ctx, -46 * s, -50 * s, 10 * s);
    star4(ctx, 48 * s, -42 * s, 9 * s);
  }

  function star4(ctx, cx, cy, r) {
    ctx.save(); ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy); ctx.stroke();
    var d = r * 0.5;
    ctx.beginPath(); ctx.moveTo(cx - d, cy - d); ctx.lineTo(cx + d, cy + d); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx + d, cy - d); ctx.lineTo(cx - d, cy + d); ctx.stroke();
    ctx.restore();
  }

  /* ═══════════════════════════════════════════════════════
   *  SERVICE TITLE — bold text in tinted band, 155 px
   * ═══════════════════════════════════════════════════════ */
  function drawTitle(ctx, title, y) {
    var bandH = 155, bandX = INNER + 50, bandW = W - (INNER + 50) * 2;
    ctx.fillStyle = T.accentLight;
    rr(ctx, bandX, y, bandW, bandH, 14); ctx.fill();
    ctx.strokeStyle = T.qrBorderLight; ctx.lineWidth = 2;
    rr(ctx, bandX, y, bandW, bandH, 14); ctx.stroke();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.titleColor;
    ctx.font = 'bold 112px ' + SERIF;
    ctx.fillText(trunc(ctx, (title || 'HOUSEKEEPING').toUpperCase(), bandW - 80), CX, y + bandH / 2);

    return y + bandH + 28;
  }

  /* ═══════════════════════════════════════════════════════
   *  DIVIDER — line + diamond + line  (width 1600)
   * ═══════════════════════════════════════════════════════ */
  function drawDivider(ctx, y, w) {
    w = w || 1600;
    var lx = CX - w / 2, rx = CX + w / 2;
    ctx.strokeStyle = T.cardBorderLight; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(lx, y); ctx.lineTo(CX - 16, y); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(CX + 16, y); ctx.lineTo(rx, y); ctx.stroke();

    ctx.fillStyle = T.accent;
    ctx.beginPath();
    ctx.moveTo(CX, y - 11); ctx.lineTo(CX + 11, y); ctx.lineTo(CX, y + 11); ctx.lineTo(CX - 11, y);
    ctx.closePath(); ctx.fill();
    return y + 44;
  }

  /* ═══════════════════════════════════════════════════════
   *  QR CODE — 1120 px QR in white card with shadow
   * ═══════════════════════════════════════════════════════ */
  async function drawQR(ctx, qrSvg, y) {
    var QSZ = 1120;
    var pad = 72;
    var boxW = QSZ + pad * 2, boxH = boxW;
    var bx = (W - boxW) / 2, by = y;

    // Outer shadow
    ctx.save();
    ctx.shadowColor = T.qrShadow; ctx.shadowBlur = 48; ctx.shadowOffsetY = 12;
    ctx.fillStyle = T.qrBg;
    rr(ctx, bx, by, boxW, boxH, 22); ctx.fill();
    ctx.restore();

    // Outer coloured border
    ctx.strokeStyle = T.qrBorder; ctx.lineWidth = 5;
    rr(ctx, bx, by, boxW, boxH, 22); ctx.stroke();

    // Inner thin border
    ctx.strokeStyle = T.qrBorderLight; ctx.lineWidth = 2;
    rr(ctx, bx + 14, by + 14, boxW - 28, boxH - 28, 16); ctx.stroke();

    // QR image
    var qrImg = await loadQrSvg(qrSvg);
    if (qrImg) ctx.drawImage(qrImg, bx + pad, by + pad, QSZ, QSZ);

    return by + boxH + 38;
  }

  /* ═══════════════════════════════════════════════════════
   *  SCAN LABEL — 64 px bold, centred below QR
   * ═══════════════════════════════════════════════════════ */
  function drawScanLabel(ctx, y) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.scanColor;
    ctx.font = 'bold 64px ' + SANS;
    ctx.fillText('Scan  \u2192  Tap  \u2192  Request Service', CX, y);
    return y + 62;
  }

  /* ═══════════════════════════════════════════════════════
   *  FEATURES — numbered list, 76 px text, 135 px rows
   * ═══════════════════════════════════════════════════════ */
  function drawFeatures(ctx, features, y) {
    var rowH = 135, iconR = 34;
    var iconX = INNER + 170;

    for (var i = 0; i < features.length; i++) {
      var fy = y + i * rowH;

      // Number circle
      ctx.fillStyle = T.featureNum;
      ctx.beginPath(); ctx.arc(iconX, fy, iconR, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = 'bold 40px ' + SANS;
      ctx.fillText(String(i + 1), iconX, fy + 1);

      // Feature text
      ctx.textAlign = 'left';
      ctx.fillStyle = T.featureText;
      ctx.font = '600 76px ' + SANS;
      ctx.fillText(trunc(ctx, features[i], W - iconX - iconR - 260), iconX + iconR + 34, fy + 2);
    }

    return y + features.length * rowH + 16;
  }

  /* ═══════════════════════════════════════════════════════
   *  ROOM BADGE — 96 px serif in coloured pill, centred
   * ═══════════════════════════════════════════════════════ */
  function drawRoomBadge(ctx, name, code, y) {
    ctx.font = 'bold 96px ' + SERIF;
    var nameText = trunc(ctx, name, W - 500);
    var tw = ctx.measureText(nameText).width;
    var pw = tw + 170, ph = 140;
    var px = (W - pw) / 2;

    ctx.fillStyle = T.badgeBg;
    rr(ctx, px, y, pw, ph, ph / 2); ctx.fill();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.badgeText;
    ctx.fillText(nameText, CX, y + ph / 2 + 2);
    y += ph + 28;

    if (code) {
      ctx.fillStyle = T.subtitleColor; ctx.globalAlpha = 0.7;
      ctx.font = '600 50px ' + MONO;
      ctx.fillText(code, CX, y);
      ctx.globalAlpha = 1;
      y += 62;
    }

    return y;
  }

  /* ═══════════════════════════════════════════════════════
   *  FOOTER — 32 px branding, centred at bottom
   * ═══════════════════════════════════════════════════════ */
  function drawFooter(ctx) {
    ctx.strokeStyle = T.cardBorderLight; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(CX - 200, H - 130); ctx.lineTo(CX + 200, H - 130); ctx.stroke();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.footerColor;
    ctx.font = '400 32px ' + SANS;
    ctx.fillText('Powered by Kodspot', CX, H - 86);
  }

  /* ═══════════════════════════════════════════════════════
   *  MAIN — generateCard
   *
   *  Sequential Y layout: each draw function returns the
   *  next Y position so elements stack perfectly with
   *  controlled gaps between them.
   * ═══════════════════════════════════════════════════════ */
  async function generateCard(cfg) {
    if (!cfg.qrSvg) return null;
    T = THEMES[cfg.theme] || THEMES.cleanBlue;

    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');

    // 1. Card background + borders + corners
    drawCardFrame(ctx);

    // 2. Header stripe (logo + org name)
    var y = await drawHeader(ctx, cfg);

    // 3. Service icon
    y = drawServiceIcon(ctx, cfg.serviceTitle, y);

    // 4. Service title band
    y = drawTitle(ctx, cfg.serviceTitle, y);

    // 5. Divider
    y = drawDivider(ctx, y + 8);

    // 6. QR code block
    y = await drawQR(ctx, cfg.qrSvg, y);

    // 7. Scan label
    y = drawScanLabel(ctx, y);

    // 8. Divider
    y = drawDivider(ctx, y + 10);

    // 9. Feature list
    var features = cfg.features || [
      'Raise a cleaning request',
      'Report a concern',
      'Get quick assistance'
    ];
    y = drawFeatures(ctx, features, y);

    // 10. Divider
    y = drawDivider(ctx, y + 8);

    // 11. Room badge
    drawRoomBadge(ctx, cfg.locationName || 'Room', cfg.qrCode, y);

    // 12. Footer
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
    generateCard:  generateCard,
    generateSheet: generateSheet,
    downloadBlob:  downloadBlob,
    safeName:      safeName,
    W: W, H: H, THEMES: THEMES
  };
})();
