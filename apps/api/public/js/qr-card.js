/**
 * KODSPOT — Premium QR Service Card v4
 * A6 (105×148 mm) @ 600 DPI = 2480 × 3508 px
 * All font sizes calculated for real-world readability at arm's length
 *
 * 600 DPI sizing reference:
 *   1 mm ≈ 23.6 px
 *   10 pt (body) ≈ 83 px     — minimum readable size
 *   14 pt (sub-head) ≈ 116 px
 *   24 pt (heading) ≈ 200 px
 *   30 pt (big title) ≈ 250 px
 */
var HospitalQR = (function () {
  'use strict';

  /* ── Canvas constants ───────────────────────────────── */
  var W = 2480, H = 3508, CX = W / 2;
  var SANS = '"Segoe UI", "SF Pro Display", Roboto, "Helvetica Neue", Arial, sans-serif';
  var MONO = '"SF Mono", "Cascadia Code", "Fira Code", Consolas, monospace';

  /* ══════════════════════════════════════════════════════
   *  THEMES — hospital-optimised muted palettes
   * ══════════════════════════════════════════════════════ */
  var THEMES = {
    cleanBlue: {
      id: 'cleanBlue', label: 'Hospital Blue',
      bg: '#F0F5F8',                       // soft blue-grey paper
      headerBg: '#1B6B8A',                 // deep teal header
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.8)',
      titleColor: '#143B4F',               // dark navy text
      titleBg: 'rgba(27,107,138,0.07)',
      divider: '#C1D8E2',
      qrBg: '#FFFFFF',
      qrBorder: '#B4CFD9',
      qrShadow: 'rgba(20,59,79,0.12)',
      featureIcon: '#1B6B8A',
      featureText: '#1C3D4D',
      badgeBg: '#E3EFF4',
      badgeText: '#143B4F',
      badgeBorder: '#B4CFD9',
      footerColor: 'rgba(27,107,138,0.30)',
      swatch: '#1B6B8A'
    },
    teal: {
      id: 'teal', label: 'Medical Teal',
      bg: '#EEF6F3',
      headerBg: '#14705A',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.8)',
      titleColor: '#0E3E30',
      titleBg: 'rgba(20,112,90,0.07)',
      divider: '#B3D9CC',
      qrBg: '#FFFFFF',
      qrBorder: '#A0CEBD',
      qrShadow: 'rgba(14,62,48,0.10)',
      featureIcon: '#14705A',
      featureText: '#0E3E30',
      badgeBg: '#DCF0E8',
      badgeText: '#0E3E30',
      badgeBorder: '#A0CEBD',
      footerColor: 'rgba(20,112,90,0.28)',
      swatch: '#14705A'
    },
    slate: {
      id: 'slate', label: 'Professional',
      bg: '#F2F3F6',
      headerBg: '#35405A',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.75)',
      titleColor: '#1C2536',
      titleBg: 'rgba(53,64,90,0.06)',
      divider: '#C8CDD8',
      qrBg: '#FFFFFF',
      qrBorder: '#B8BFCC',
      qrShadow: 'rgba(28,37,54,0.10)',
      featureIcon: '#35405A',
      featureText: '#1C2536',
      badgeBg: '#E4E7EE',
      badgeText: '#1C2536',
      badgeBorder: '#B8BFCC',
      footerColor: 'rgba(53,64,90,0.25)',
      swatch: '#35405A'
    },
    purple: {
      id: 'purple', label: 'Royal Purple',
      bg: '#F4F1F8',
      headerBg: '#5B37A0',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.8)',
      titleColor: '#2D1952',
      titleBg: 'rgba(91,55,160,0.06)',
      divider: '#CFBFE5',
      qrBg: '#FFFFFF',
      qrBorder: '#C0AED8',
      qrShadow: 'rgba(45,25,82,0.10)',
      featureIcon: '#5B37A0',
      featureText: '#2D1952',
      badgeBg: '#EBE3F5',
      badgeText: '#2D1952',
      badgeBorder: '#C0AED8',
      footerColor: 'rgba(91,55,160,0.25)',
      swatch: '#5B37A0'
    },
    warm: {
      id: 'warm', label: 'Warm Earth',
      bg: '#F8F3EF',
      headerBg: '#8B5A3C',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.8)',
      titleColor: '#3D261A',
      titleBg: 'rgba(139,90,60,0.06)',
      divider: '#D6C1AD',
      qrBg: '#FFFFFF',
      qrBorder: '#C8AE96',
      qrShadow: 'rgba(61,38,26,0.10)',
      featureIcon: '#8B5A3C',
      featureText: '#3D261A',
      badgeBg: '#F0E5DA',
      badgeText: '#3D261A',
      badgeBorder: '#C8AE96',
      footerColor: 'rgba(139,90,60,0.25)',
      swatch: '#8B5A3C'
    },
    emerald: {
      id: 'emerald', label: 'Emerald Green',
      bg: '#EFF7F2',
      headerBg: '#256D45',
      headerText: '#FFFFFF',
      headerSub: 'rgba(255,255,255,0.8)',
      titleColor: '#133524',
      titleBg: 'rgba(37,109,69,0.06)',
      divider: '#AED4BC',
      qrBg: '#FFFFFF',
      qrBorder: '#96C8A8',
      qrShadow: 'rgba(19,53,36,0.10)',
      featureIcon: '#256D45',
      featureText: '#133524',
      badgeBg: '#DDF0E3',
      badgeText: '#133524',
      badgeBorder: '#96C8A8',
      footerColor: 'rgba(37,109,69,0.25)',
      swatch: '#256D45'
    }
  };

  var T = THEMES.cleanBlue;

  /* ── Drawing helpers ────────────────────────────────── */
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
   *  1. CARD BACKGROUND — soft coloured paper with border
   * ══════════════════════════════════════════════════════ */
  function drawBackground(ctx) {
    // Outer fill
    ctx.fillStyle = T.bg;
    rr(ctx, 0, 0, W, H, 64); ctx.fill();

    // Fine outer card border
    ctx.strokeStyle = T.divider; ctx.lineWidth = 5;
    rr(ctx, 36, 36, W - 72, H - 72, 52); ctx.stroke();
  }

  /* ══════════════════════════════════════════════════════
   *  2. HEADER BAND — coloured stripe with org name + logo
   * ══════════════════════════════════════════════════════ */
  async function drawHeader(ctx, cfg) {
    var hx = 70, hy = 70, hw = W - 140, hh = 320, hr = 40;

    // Header background
    ctx.fillStyle = T.headerBg;
    rr(ctx, hx, hy, hw, hh, hr); ctx.fill();

    // ── Org logo (left side, adaptive shape) ──
    var logoSize = 160, logoPad = 60;
    var logoX = hx + logoPad, logoY = hy + (hh - logoSize) / 2;
    var textStartX = logoX + logoSize + 50;
    var hasLogo = false;

    if (cfg.logoUrl) {
      var logoImg = await loadImg(cfg.logoUrl);
      if (logoImg) {
        hasLogo = true;
        // White backing circle
        ctx.fillStyle = 'rgba(255,255,255,0.95)';
        ctx.beginPath();
        ctx.arc(logoX + logoSize / 2, logoY + logoSize / 2, logoSize / 2 + 8, 0, Math.PI * 2);
        ctx.fill();

        // Draw logo preserving aspect ratio
        var lw = logoImg.naturalWidth || logoImg.width;
        var lh = logoImg.naturalHeight || logoImg.height;
        var scale = Math.min(logoSize / lw, logoSize / lh) * 0.85;
        var dw = lw * scale, dh = lh * scale;
        var dx = logoX + (logoSize - dw) / 2;
        var dy = logoY + (logoSize - dh) / 2;

        ctx.save();
        ctx.beginPath();
        ctx.arc(logoX + logoSize / 2, logoY + logoSize / 2, logoSize / 2, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(logoImg, dx, dy, dw, dh);
        ctx.restore();
      }
    }

    if (!hasLogo) textStartX = hx + logoPad;

    // ── Org name ──
    var maxTextW = hx + hw - logoPad - textStartX;
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.headerText;
    ctx.font = 'bold 72px ' + SANS;
    ctx.fillText(trunc(ctx, (cfg.orgName || 'Organization').toUpperCase(), maxTextW), textStartX, hy + hh / 2 - 28);

    // ── Org type or tagline ──
    ctx.fillStyle = T.headerSub;
    ctx.font = '500 44px ' + SANS;
    var orgType = cfg.orgType || 'HOSPITAL';
    var typeLabels = { HOTEL: 'Hotel', HOSPITAL: 'Hospital', HOSTEL: 'Hostel', OFFICE: 'Office', OTHER: 'Organisation' };
    ctx.fillText(typeLabels[orgType] || orgType, textStartX, hy + hh / 2 + 35);

    return hy + hh + 40;
  }

  /* ══════════════════════════════════════════════════════
   *  3. SERVICE ICON — large, bold, recognisable
   *     ~280 px tall ≈ 12 mm — clearly visible
   * ══════════════════════════════════════════════════════ */
  function drawServiceIcon(ctx, title, y) {
    var SZ = 280;
    ctx.save();
    ctx.translate(CX, y + SZ / 2);
    ctx.strokeStyle = T.titleColor;
    ctx.fillStyle = T.titleColor;
    ctx.lineWidth = 10; ctx.lineCap = 'round'; ctx.lineJoin = 'round';

    var t = (title || '').toLowerCase();
    if (t.indexOf('hygiene') >= 0 || t.indexOf('nursing') >= 0 || t.indexOf('floor') >= 0) {
      drawShieldCross(ctx);
    } else {
      drawMopBucket(ctx);
    }
    ctx.restore();
    return y + SZ + 20;
  }

  /* Cleaning — stylised mop in bucket with sparkle stars */
  function drawMopBucket(ctx) {
    var s = 1.6; // scale for visibility

    // ── Bucket ──
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(-55 * s, -6 * s);          // top-left
    ctx.lineTo(-46 * s, 60 * s);           // bottom-left
    ctx.quadraticCurveTo(0, 74 * s, 46 * s, 60 * s);  // curved bottom
    ctx.lineTo(55 * s, -6 * s);            // top-right
    ctx.closePath(); ctx.stroke();

    // Bucket handle (semi-circle)
    ctx.beginPath(); ctx.arc(0, -6 * s, 38 * s, Math.PI, 0); ctx.stroke();

    // Bucket horizontal stripe
    ctx.lineWidth = 4;
    ctx.beginPath(); ctx.moveTo(-52 * s, 10 * s); ctx.lineTo(52 * s, 10 * s); ctx.stroke();

    // Water surface
    ctx.globalAlpha = 0.12; ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(-48 * s, 22 * s);
    ctx.quadraticCurveTo(-20 * s, 36 * s, 0, 26 * s);
    ctx.quadraticCurveTo(20 * s, 16 * s, 48 * s, 28 * s);
    ctx.lineTo(46 * s, 60 * s);
    ctx.quadraticCurveTo(0, 74 * s, -46 * s, 60 * s);
    ctx.closePath(); ctx.fill();
    ctx.globalAlpha = 1;

    // ── Mop handle (diagonal) ──
    ctx.lineWidth = 12;
    ctx.beginPath(); ctx.moveTo(20 * s, -12 * s); ctx.lineTo(78 * s, -88 * s); ctx.stroke();
    // Handle grip
    ctx.lineWidth = 16;
    ctx.beginPath(); ctx.moveTo(72 * s, -80 * s); ctx.lineTo(82 * s, -92 * s); ctx.stroke();

    // Mop head strands
    ctx.lineWidth = 5;
    for (var i = -3; i <= 3; i++) {
      ctx.beginPath();
      ctx.moveTo((20 + i * 8) * s, -12 * s);
      ctx.quadraticCurveTo((16 + i * 9) * s, 12 * s, (12 + i * 10) * s, 24 * s);
      ctx.stroke();
    }

    // ── Sparkles — 3 stars ──
    drawStar(ctx, -72 * s, -55 * s, 16 * s);
    drawStar(ctx, 68 * s, -32 * s, 12 * s);
    drawStar(ctx, -38 * s, -80 * s, 10 * s);
  }

  /* Nursing — shield with medical cross */
  function drawShieldCross(ctx) {
    var s = 1.6;
    ctx.lineWidth = 10;

    // Shield outline
    ctx.beginPath();
    ctx.moveTo(0, -84 * s);
    ctx.quadraticCurveTo(72 * s, -78 * s, 72 * s, -12 * s);
    ctx.quadraticCurveTo(72 * s, 52 * s, 0, 84 * s);
    ctx.quadraticCurveTo(-72 * s, 52 * s, -72 * s, -12 * s);
    ctx.quadraticCurveTo(-72 * s, -78 * s, 0, -84 * s);
    ctx.stroke();

    // Medical cross (thick)
    ctx.lineWidth = 18;
    ctx.beginPath(); ctx.moveTo(0, -38 * s); ctx.lineTo(0, 38 * s); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(-38 * s, 0); ctx.lineTo(38 * s, 0); ctx.stroke();

    drawStar(ctx, -60 * s, -68 * s, 12 * s);
    drawStar(ctx, 65 * s, -56 * s, 10 * s);
  }

  /* 4-point sparkle star */
  function drawStar(ctx, cx, cy, r) {
    ctx.save(); ctx.lineWidth = 4;
    ctx.beginPath(); ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy); ctx.stroke();
    var d = r * 0.5;
    ctx.beginPath(); ctx.moveTo(cx - d, cy - d); ctx.lineTo(cx + d, cy + d); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx + d, cy - d); ctx.lineTo(cx - d, cy + d); ctx.stroke();
    ctx.restore();
  }

  /* ══════════════════════════════════════════════════════
   *  4. SERVICE TITLE — large & bold (≈ 200 px = 24 pt)
   * ══════════════════════════════════════════════════════ */
  function drawTitle(ctx, title, y) {
    // Subtle title background band
    var bandH = 140, bandPad = 120;
    ctx.fillStyle = T.titleBg;
    rr(ctx, bandPad, y - 12, W - bandPad * 2, bandH, 24); ctx.fill();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.titleColor;
    ctx.font = 'bold 120px ' + SANS;
    ctx.fillText(trunc(ctx, (title || 'Housekeeping').toUpperCase(), W - 300), CX, y + bandH / 2 - 10);

    return y + bandH + 20;
  }

  /* ══════════════════════════════════════════════════════
   *  5. DIVIDER — thin line with centre diamond
   * ══════════════════════════════════════════════════════ */
  function drawDivider(ctx, y, w) {
    w = w || 1600;
    var lx = CX - w / 2, rx = CX + w / 2;
    ctx.strokeStyle = T.divider; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(lx, y); ctx.lineTo(CX - 16, y); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(CX + 16, y); ctx.lineTo(rx, y); ctx.stroke();

    ctx.fillStyle = T.featureIcon;
    ctx.beginPath();
    ctx.moveTo(CX, y - 10); ctx.lineTo(CX + 10, y); ctx.lineTo(CX, y + 10); ctx.lineTo(CX - 10, y);
    ctx.closePath(); ctx.fill();
    return y + 45;
  }

  /* ══════════════════════════════════════════════════════
   *  6. QR CODE — white card with shadow, centred
   *     QR size 1020 px ≈ 43 mm — easy to scan
   * ══════════════════════════════════════════════════════ */
  async function drawQR(ctx, qrSvg, y) {
    var QSZ = 1020, PAD = 80;
    var boxW = QSZ + PAD * 2, boxH = QSZ + PAD * 2 + 110;
    var bx = (W - boxW) / 2, by = y;

    // Shadow
    ctx.save();
    ctx.shadowColor = T.qrShadow; ctx.shadowBlur = 50; ctx.shadowOffsetY = 14;
    ctx.fillStyle = T.qrBg;
    rr(ctx, bx, by, boxW, boxH, 36); ctx.fill();
    ctx.restore();

    // Border
    ctx.strokeStyle = T.qrBorder; ctx.lineWidth = 3;
    rr(ctx, bx, by, boxW, boxH, 36); ctx.stroke();

    // QR image
    var qrImg = await loadQrImage(qrSvg);
    if (qrImg) ctx.drawImage(qrImg, bx + PAD, by + PAD, QSZ, QSZ);

    // "Scan to Request Service" — 56 px ≈ 2.4 mm ≈ 7 pt
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.featureIcon;
    ctx.font = 'italic 56px ' + SANS;
    ctx.fillText('Scan to Request Service', CX, by + PAD + QSZ + 60);

    return by + boxH + 55;
  }

  /* ══════════════════════════════════════════════════════
   *  7. FEATURES — 3 items with icons + text
   *     Text 80 px ≈ 3.4 mm ≈ 10 pt — comfortably readable
   * ══════════════════════════════════════════════════════ */
  function drawFeatures(ctx, features, y) {
    var iconR = 32, gap = 130, lx = 340;

    for (var i = 0; i < features.length; i++) {
      var fy = y + i * gap;
      var ix = lx, iy = fy;

      // Icon circle background
      ctx.fillStyle = T.titleBg;
      ctx.beginPath(); ctx.arc(ix, iy, iconR + 12, 0, Math.PI * 2); ctx.fill();

      ctx.save();
      ctx.translate(ix, iy);
      ctx.strokeStyle = T.featureIcon; ctx.fillStyle = T.featureIcon;
      ctx.lineWidth = 5; ctx.lineCap = 'round'; ctx.lineJoin = 'round';

      if (i === 0) featureIconBroom(ctx);
      else if (i === 1) featureIconAlert(ctx);
      else featureIconWifi(ctx);
      ctx.restore();

      // Feature text
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = T.featureText;
      ctx.font = '500 80px ' + SANS;
      ctx.fillText(trunc(ctx, features[i], W - lx - iconR - 420), ix + iconR + 40, iy);
    }

    return y + features.length * gap + 15;
  }

  /* Feature mini-icons (drawn at origin) */
  function featureIconBroom(ctx) {
    // Small bucket
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(-12, -4); ctx.lineTo(-9, 16); ctx.lineTo(9, 16); ctx.lineTo(12, -4);
    ctx.closePath(); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, -4, 8, Math.PI, 0); ctx.stroke();
  }

  function featureIconAlert(ctx) {
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(0, -14); ctx.lineTo(16, 14); ctx.lineTo(-16, 14); ctx.closePath(); ctx.stroke();
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(0, -5); ctx.lineTo(0, 5); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 10, 2, 0, Math.PI * 2); ctx.fill();
  }

  function featureIconWifi(ctx) {
    ctx.lineWidth = 3.5;
    ctx.beginPath(); ctx.arc(0, 6, 5, -2.5, -0.64); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 6, 12, -2.4, -0.74); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 6, 19, -2.3, -0.84); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 10, 2, 0, Math.PI * 2); ctx.fill();
  }

  /* ══════════════════════════════════════════════════════
   *  8. ROOM BADGE — prominent pill with room name
   *     Name 100 px ≈ 4.2 mm ≈ 12 pt — bold & clear
   * ══════════════════════════════════════════════════════ */
  function drawRoomBadge(ctx, name, code, y) {
    y = drawDivider(ctx, y, 1400) + 10;

    // Room name in large pill badge
    ctx.font = 'bold 100px ' + SANS;
    var nameText = trunc(ctx, name, W - 500);
    var tw = ctx.measureText(nameText).width;
    var pw = tw + 160, ph = 130;

    ctx.fillStyle = T.badgeBg;
    rr(ctx, (W - pw) / 2, y - ph / 2, pw, ph, ph / 2); ctx.fill();
    ctx.strokeStyle = T.badgeBorder; ctx.lineWidth = 3;
    rr(ctx, (W - pw) / 2, y - ph / 2, pw, ph, ph / 2); ctx.stroke();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.badgeText;
    ctx.fillText(nameText, CX, y + 2);
    y += ph / 2 + 35;

    // QR code text
    if (code) {
      ctx.fillStyle = T.featureIcon; ctx.globalAlpha = 0.6;
      ctx.font = '600 52px ' + MONO;
      ctx.fillText(code, CX, y);
      ctx.globalAlpha = 1;
      y += 60;
    }
    return y;
  }

  /* ══════════════════════════════════════════════════════
   *  9. FOOTER — Kodspot branding, tiny
   * ══════════════════════════════════════════════════════ */
  function drawFooter(ctx) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.footerColor;
    ctx.font = '400 30px ' + SANS;
    ctx.fillText('Powered by Kodspot', CX, H - 80);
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

    // 1. Background
    drawBackground(ctx);

    // 2. Header band with org name + logo
    var y = await drawHeader(ctx, cfg);

    // 3. Service icon
    y = drawServiceIcon(ctx, cfg.serviceTitle, y + 10);

    // 4. Service title
    y = drawTitle(ctx, cfg.serviceTitle, y);

    // 5. Divider
    y = drawDivider(ctx, y, 1600);

    // 6. QR code block
    y = await drawQR(ctx, cfg.qrSvg, y);

    // 7. Features
    var features = cfg.features || [
      'Raise a cleaning request',
      'Report a concern',
      'Get quick assistance'
    ];
    y = drawFeatures(ctx, features, y);

    // 8. Room badge
    drawRoomBadge(ctx, cfg.locationName || 'Room', cfg.qrCode, y + 10);

    // 9. Footer
    drawFooter(ctx);

    return new Promise(function (ok) { canvas.toBlob(ok, 'image/png', 1.0); });
  }

  /* ── Download util ──────────────────────────────────── */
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
