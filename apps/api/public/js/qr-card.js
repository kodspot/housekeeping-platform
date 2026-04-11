/**
 * KODSPOT — Premium QR Card Generator v3.0
 * 600 DPI A6 · Clean professional service-card design
 * Matches reference: minimalist, card-like, unique service icons
 */
var HospitalQR = (function () {
  'use strict';

  var W = 2480, H = 3508, CX = W / 2;
  var FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  var MONO = '"SFMono-Regular", "Cascadia Code", Consolas, monospace';

  /* ── Clean Minimalist Themes ─────────────────────────────────────── */
  var THEMES = {
    cleanBlue: {
      id: 'cleanBlue', label: 'Clean Blue',
      accent: '#4A7C8F', accentDark: '#3A6473', accentLight: '#E8F1F4',
      cardBg: '#F7F4F0', cardBorder: '#D4C9BE',
      qrCardBg: '#FFFFFF', qrCardBorder: '#B8C9D4', qrCardShadow: 'rgba(74,124,143,0.12)',
      text: '#2C3E50', textMuted: '#7F8C8D', textLight: '#A0AEB2',
      badgeBg: '#E8F1F4', badgeText: '#4A7C8F', badgeBorder: '#B8C9D4',
      waveFill: 'rgba(74,124,143,0.06)', waveStroke: 'rgba(74,124,143,0.12)',
      footerText: 'rgba(74,124,143,0.30)',
      swatch: '#4A7C8F'
    },
    teal: {
      id: 'teal', label: 'Kodspot Teal',
      accent: '#1A7F64', accentDark: '#146B54', accentLight: '#E6F5F0',
      cardBg: '#F5F7F4', cardBorder: '#C5D4C9',
      qrCardBg: '#FFFFFF', qrCardBorder: '#A8CEBE', qrCardShadow: 'rgba(26,127,100,0.10)',
      text: '#1E3A2F', textMuted: '#6B8F80', textLight: '#93ADA1',
      badgeBg: '#E6F5F0', badgeText: '#1A7F64', badgeBorder: '#A8CEBE',
      waveFill: 'rgba(26,127,100,0.05)', waveStroke: 'rgba(26,127,100,0.10)',
      footerText: 'rgba(26,127,100,0.28)',
      swatch: '#1A7F64'
    },
    slate: {
      id: 'slate', label: 'Professional',
      accent: '#4A5568', accentDark: '#2D3748', accentLight: '#EDF2F7',
      cardBg: '#F7F8FA', cardBorder: '#CBD5E0',
      qrCardBg: '#FFFFFF', qrCardBorder: '#CBD5E0', qrCardShadow: 'rgba(45,55,72,0.10)',
      text: '#1A202C', textMuted: '#718096', textLight: '#A0AEC0',
      badgeBg: '#EDF2F7', badgeText: '#4A5568', badgeBorder: '#CBD5E0',
      waveFill: 'rgba(74,85,104,0.04)', waveStroke: 'rgba(74,85,104,0.08)',
      footerText: 'rgba(74,85,104,0.25)',
      swatch: '#4A5568'
    },
    purple: {
      id: 'purple', label: 'Royal Purple',
      accent: '#6B46A5', accentDark: '#553A85', accentLight: '#F0EBF8',
      cardBg: '#F8F6FB', cardBorder: '#D1C4E9',
      qrCardBg: '#FFFFFF', qrCardBorder: '#C5B3DE', qrCardShadow: 'rgba(107,70,165,0.10)',
      text: '#2D1B4E', textMuted: '#8B7BA8', textLight: '#ADA0C4',
      badgeBg: '#F0EBF8', badgeText: '#6B46A5', badgeBorder: '#C5B3DE',
      waveFill: 'rgba(107,70,165,0.04)', waveStroke: 'rgba(107,70,165,0.08)',
      footerText: 'rgba(107,70,165,0.25)',
      swatch: '#6B46A5'
    },
    warm: {
      id: 'warm', label: 'Warm Earth',
      accent: '#A0664B', accentDark: '#8B5740', accentLight: '#FAF0EB',
      cardBg: '#FBF7F4', cardBorder: '#DBC7B8',
      qrCardBg: '#FFFFFF', qrCardBorder: '#D4BCA8', qrCardShadow: 'rgba(160,102,75,0.10)',
      text: '#3E2C22', textMuted: '#8B776B', textLight: '#B5A295',
      badgeBg: '#FAF0EB', badgeText: '#A0664B', badgeBorder: '#D4BCA8',
      waveFill: 'rgba(160,102,75,0.04)', waveStroke: 'rgba(160,102,75,0.08)',
      footerText: 'rgba(160,102,75,0.25)',
      swatch: '#A0664B'
    },
    emerald: {
      id: 'emerald', label: 'Emerald',
      accent: '#2D8A5E', accentDark: '#1F6E48', accentLight: '#E8F7EF',
      cardBg: '#F4F9F6', cardBorder: '#B5D8C4',
      qrCardBg: '#FFFFFF', qrCardBorder: '#A8D0B8', qrCardShadow: 'rgba(45,138,94,0.10)',
      text: '#1A3D2A', textMuted: '#5E8F72', textLight: '#88B59A',
      badgeBg: '#E8F7EF', badgeText: '#2D8A5E', badgeBorder: '#A8D0B8',
      waveFill: 'rgba(45,138,94,0.04)', waveStroke: 'rgba(45,138,94,0.08)',
      footerText: 'rgba(45,138,94,0.25)',
      swatch: '#2D8A5E'
    }
  };

  var T = THEMES.cleanBlue;

  /* ── Utilities ──────────────────────────────────────────────────── */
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

  function truncText(ctx, text, maxW) {
    var d = text;
    while (ctx.measureText(d).width > maxW && d.length > 3) d = d.slice(0, -1);
    if (d !== text) d += '\u2026';
    return d;
  }

  function safeName(n) {
    return (n || 'room').replace(/[^a-zA-Z0-9\s]/g, '').replace(/\s+/g, '_').substring(0, 40);
  }

  /* ── Card Background — subtle paper texture ──────────────────── */
  function drawCardBackground(ctx) {
    ctx.fillStyle = T.cardBg;
    rr(ctx, 0, 0, W, H, 60); ctx.fill();

    // Paper texture
    ctx.globalAlpha = 0.018;
    ctx.fillStyle = T.accent;
    for (var i = 0; i < 500; i++) {
      ctx.beginPath();
      ctx.arc(Math.random() * W, Math.random() * H, Math.random() * 3 + 1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Outer border
    ctx.strokeStyle = T.cardBorder;
    ctx.lineWidth = 4;
    rr(ctx, 40, 40, W - 80, H - 80, 48); ctx.stroke();

    // Inner fine line
    ctx.globalAlpha = 0.35;
    ctx.lineWidth = 1.5;
    rr(ctx, 62, 62, W - 124, H - 124, 40); ctx.stroke();
    ctx.globalAlpha = 1;
  }

  /* ── Sparkle helper ──────────────────────────────────────────── */
  function drawSparkle(ctx, x, y, r) {
    ctx.save(); ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(x, y - r); ctx.lineTo(x, y + r); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x - r, y); ctx.lineTo(x + r, y); ctx.stroke();
    var d = r * 0.55;
    ctx.beginPath(); ctx.moveTo(x - d, y - d); ctx.lineTo(x + d, y + d); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x + d, y - d); ctx.lineTo(x - d, y + d); ctx.stroke();
    ctx.restore();
  }

  /* ── Service Icon — minimalist line-art ──────────────────────── */
  function drawServiceIcon(ctx, serviceTitle, startY) {
    var iconSz = 280, y = startY;
    ctx.save();
    ctx.translate(CX, y + iconSz / 2);
    ctx.strokeStyle = T.accent; ctx.fillStyle = T.accent;
    ctx.lineWidth = 8; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    var title = (serviceTitle || '').toLowerCase();
    if (title.indexOf('hygiene') !== -1 || title.indexOf('nursing') !== -1 || title.indexOf('floor') !== -1) {
      drawNursingIcon(ctx, iconSz / 200);
    } else {
      drawCleaningIcon(ctx, iconSz / 200);
    }
    ctx.restore();
    return y + iconSz + 30;
  }

  function drawCleaningIcon(ctx, s) {
    // Bucket body
    ctx.lineWidth = 7 * s;
    ctx.beginPath();
    ctx.moveTo(-50 * s, 10 * s); ctx.lineTo(-42 * s, 65 * s);
    ctx.lineTo(42 * s, 65 * s); ctx.lineTo(50 * s, 10 * s);
    ctx.closePath(); ctx.stroke();
    // Bucket handle
    ctx.beginPath(); ctx.arc(0, 10 * s, 35 * s, Math.PI, 0); ctx.stroke();
    // Water
    ctx.globalAlpha = 0.15;
    ctx.beginPath();
    ctx.moveTo(-44 * s, 25 * s);
    ctx.quadraticCurveTo(0, 45 * s, 44 * s, 25 * s);
    ctx.lineTo(42 * s, 65 * s); ctx.lineTo(-42 * s, 65 * s);
    ctx.closePath(); ctx.fill();
    ctx.globalAlpha = 1;
    // Mop handle
    ctx.lineWidth = 9 * s;
    ctx.beginPath(); ctx.moveTo(25 * s, -5 * s); ctx.lineTo(75 * s, -85 * s); ctx.stroke();
    // Mop head strands
    ctx.lineWidth = 5 * s;
    for (var i = -18; i <= 18; i += 9) {
      ctx.beginPath();
      ctx.moveTo((25 + i) * s, -5 * s); ctx.lineTo((20 + i) * s, 22 * s);
      ctx.stroke();
    }
    // Sparkles
    drawSparkle(ctx, -70 * s, -50 * s, 12 * s);
    drawSparkle(ctx, 65 * s, -25 * s, 10 * s);
    drawSparkle(ctx, -25 * s, -75 * s, 8 * s);
  }

  function drawNursingIcon(ctx, s) {
    // Shield
    ctx.lineWidth = 8 * s;
    ctx.beginPath();
    ctx.moveTo(0, -80 * s);
    ctx.quadraticCurveTo(70 * s, -75 * s, 70 * s, -10 * s);
    ctx.quadraticCurveTo(70 * s, 50 * s, 0, 80 * s);
    ctx.quadraticCurveTo(-70 * s, 50 * s, -70 * s, -10 * s);
    ctx.quadraticCurveTo(-70 * s, -75 * s, 0, -80 * s);
    ctx.stroke();
    // Cross
    ctx.lineWidth = 10 * s;
    ctx.beginPath(); ctx.moveTo(0, -35 * s); ctx.lineTo(0, 35 * s); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(-35 * s, 0); ctx.lineTo(35 * s, 0); ctx.stroke();
    drawSparkle(ctx, -55 * s, -65 * s, 10 * s);
    drawSparkle(ctx, 60 * s, -55 * s, 8 * s);
  }

  /* ── Org Logo — small circle or name ──────────────────────────── */
  async function drawOrgLogo(ctx, cfg, startY) {
    var logoSz = 120, y = startY;

    if (cfg.logoUrl) {
      var logoImg = await loadImg(cfg.logoUrl);
      if (logoImg) {
        ctx.fillStyle = '#FFFFFF';
        ctx.beginPath(); ctx.arc(CX, y + logoSz / 2, logoSz / 2 + 6, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = T.accent; ctx.lineWidth = 3; ctx.globalAlpha = 0.3;
        ctx.beginPath(); ctx.arc(CX, y + logoSz / 2, logoSz / 2 + 8, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.save();
        ctx.beginPath(); ctx.arc(CX, y + logoSz / 2, logoSz / 2, 0, Math.PI * 2); ctx.clip();
        ctx.drawImage(logoImg, CX - logoSz / 2, y, logoSz, logoSz);
        ctx.restore();
        y += logoSz + 18;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = T.textMuted; ctx.font = '500 38px ' + FONT;
        ctx.fillText(truncText(ctx, (cfg.orgName || '').toUpperCase(), W - 400), CX, y);
        return y + 45;
      }
    }

    // No logo — just org name
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.textMuted; ctx.font = '600 42px ' + FONT;
    ctx.fillText(truncText(ctx, (cfg.orgName || '').toUpperCase(), W - 300), CX, y + 30);
    return y + 75;
  }

  /* ── Service Title — bold heading ──────────────────────────────── */
  function drawServiceTitle(ctx, title, startY) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.text; ctx.font = 'bold 110px ' + FONT;
    ctx.fillText(truncText(ctx, title, W - 300), CX, startY);
    return startY + 70;
  }

  /* ── Divider — thin line with diamond ──────────────────────────── */
  function drawDivider(ctx, y, w) {
    w = w || 700;
    ctx.strokeStyle = T.cardBorder; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(CX - w / 2, y); ctx.lineTo(CX - 12, y); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(CX + 12, y); ctx.lineTo(CX + w / 2, y); ctx.stroke();
    ctx.fillStyle = T.accent;
    ctx.beginPath();
    ctx.moveTo(CX, y - 8); ctx.lineTo(CX + 8, y); ctx.lineTo(CX, y + 8); ctx.lineTo(CX - 8, y);
    ctx.closePath(); ctx.fill();
    return y + 50;
  }

  /* ── QR Section — white card with shadow ───────────────────────── */
  async function drawQRSection(ctx, qrSvg, startY) {
    var qrSz = 1100, pad = 80;
    var boxW = qrSz + pad * 2, boxH = boxW + 100;
    var bx = (W - boxW) / 2, by = startY;

    // Shadow
    ctx.save();
    ctx.shadowColor = T.qrCardShadow; ctx.shadowBlur = 40; ctx.shadowOffsetY = 12;
    ctx.fillStyle = T.qrCardBg;
    rr(ctx, bx, by, boxW, boxH, 32); ctx.fill();
    ctx.restore();

    // Border
    ctx.strokeStyle = T.qrCardBorder; ctx.lineWidth = 3;
    rr(ctx, bx, by, boxW, boxH, 32); ctx.stroke();

    // QR image
    var qrImg = await loadQrImage(qrSvg);
    if (qrImg) ctx.drawImage(qrImg, bx + pad, by + pad, qrSz, qrSz);

    // "Scan to Request Service"
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.textMuted; ctx.font = 'italic 46px ' + FONT;
    ctx.fillText('Scan to Request Service', CX, by + pad + qrSz + 50);

    return by + boxH + 50;
  }

  /* ── Feature Icons ─────────────────────────────────────────────── */
  function drawFeatureIconBroom(ctx, s) {
    ctx.beginPath();
    ctx.moveTo(-18 * s, -8 * s); ctx.lineTo(-14 * s, 18 * s);
    ctx.lineTo(14 * s, 18 * s); ctx.lineTo(18 * s, -8 * s);
    ctx.closePath(); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, -8 * s, 12 * s, Math.PI, 0); ctx.stroke();
  }

  function drawFeatureIconAlert(ctx, s) {
    ctx.beginPath();
    ctx.moveTo(0, -18 * s); ctx.lineTo(20 * s, 18 * s); ctx.lineTo(-20 * s, 18 * s);
    ctx.closePath(); ctx.stroke();
    ctx.lineWidth = 4 * s;
    ctx.beginPath(); ctx.moveTo(0, -8 * s); ctx.lineTo(0, 6 * s); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 13 * s, 2.5 * s, 0, Math.PI * 2); ctx.fill();
  }

  function drawFeatureIconPhone(ctx, s) {
    ctx.beginPath();
    ctx.arc(0, 0, 18 * s, 0, Math.PI * 2); ctx.stroke();
    // Signal waves
    ctx.lineWidth = 3 * s;
    ctx.beginPath(); ctx.arc(-2 * s, -2 * s, 7 * s, -0.9, 0.9); ctx.stroke();
    ctx.beginPath(); ctx.arc(-2 * s, -2 * s, 13 * s, -0.7, 0.7); ctx.stroke();
    // Dot
    ctx.beginPath(); ctx.arc(-2 * s, -2 * s, 2.5 * s, 0, Math.PI * 2); ctx.fill();
  }

  /* ── Feature Items — icons + text ──────────────────────────────── */
  function drawFeatures(ctx, features, startY) {
    var y = startY + 15, lx = 300, iconSz = 48;

    for (var i = 0; i < features.length; i++) {
      var fy = y + i * 110;
      ctx.save();
      ctx.translate(lx, fy);
      ctx.strokeStyle = T.accent; ctx.fillStyle = T.accent;
      ctx.lineWidth = 5; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      var s = iconSz / 48;
      if (i === 0) drawFeatureIconBroom(ctx, s);
      else if (i === 1) drawFeatureIconAlert(ctx, s);
      else drawFeatureIconPhone(ctx, s);
      ctx.restore();

      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = T.text; ctx.font = '500 48px ' + FONT;
      ctx.fillText(truncText(ctx, features[i], W - lx - iconSz - 300), lx + iconSz + 35, fy);
    }
    return y + features.length * 110 + 20;
  }

  /* ── Room Badge — pill with room name ──────────────────────────── */
  function drawRoomBadge(ctx, name, qrCode, startY) {
    var y = drawDivider(ctx, startY, 600);
    y += 15;

    ctx.font = 'bold 76px ' + FONT;
    var nameText = truncText(ctx, name, W - 500);
    var tw = ctx.measureText(nameText).width;
    var pw = tw + 120, ph = 108;

    ctx.fillStyle = T.badgeBg;
    rr(ctx, (W - pw) / 2, y - ph / 2, pw, ph, ph / 2); ctx.fill();
    ctx.strokeStyle = T.badgeBorder; ctx.lineWidth = 2;
    rr(ctx, (W - pw) / 2, y - ph / 2, pw, ph, ph / 2); ctx.stroke();

    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.text; ctx.fillText(nameText, CX, y);
    y += ph / 2 + 28;

    if (qrCode) {
      ctx.fillStyle = T.textLight; ctx.font = '500 38px ' + MONO;
      ctx.fillText('Code: ' + qrCode, CX, y);
      y += 48;
    }
    return y;
  }

  /* ── Decorative Waves — subtle bottom curves ───────────────────── */
  function drawWaves(ctx) {
    ctx.save();
    // Left wave
    ctx.fillStyle = T.waveFill;
    ctx.beginPath();
    ctx.moveTo(60, H - 80);
    ctx.quadraticCurveTo(250, H - 260, 480, H - 120);
    ctx.quadraticCurveTo(350, H - 30, 60, H - 60);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = T.waveStroke; ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(80, H - 280);
    ctx.quadraticCurveTo(180, H - 190, 130, H - 100);
    ctx.quadraticCurveTo(100, H - 50, 220, H - 65);
    ctx.stroke();

    // Right wave
    ctx.fillStyle = T.waveFill;
    ctx.beginPath();
    ctx.moveTo(W - 60, H - 70);
    ctx.quadraticCurveTo(W - 250, H - 230, W - 480, H - 110);
    ctx.quadraticCurveTo(W - 350, H - 25, W - 60, H - 55);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = T.waveStroke;
    ctx.beginPath();
    ctx.moveTo(W - 80, H - 240);
    ctx.quadraticCurveTo(W - 180, H - 170, W - 130, H - 90);
    ctx.quadraticCurveTo(W - 100, H - 45, W - 220, H - 60);
    ctx.stroke();
    ctx.restore();
  }

  /* ── Footer — tiny branding ────────────────────────────────────── */
  function drawFooter(ctx) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = T.footerText; ctx.font = '400 24px ' + FONT;
    ctx.fillText('Powered by Kodspot', CX, H - 70);
  }

  /* ══════════════════════════════════════════════════════════════════
   *  GENERATE CARD
   * ══════════════════════════════════════════════════════════════════ */
  async function generateCard(cfg) {
    if (!cfg.qrSvg) return null;
    T = THEMES[cfg.theme] || THEMES.cleanBlue;

    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');

    drawCardBackground(ctx);
    var y = 120;
    y = await drawOrgLogo(ctx, cfg, y);
    y = drawServiceIcon(ctx, cfg.serviceTitle, y);
    y = drawServiceTitle(ctx, cfg.serviceTitle || 'Housekeeping', y);
    y = drawDivider(ctx, y + 20, 700);
    y = await drawQRSection(ctx, cfg.qrSvg, y);

    var features = cfg.features || [
      'Raise cleaning requests',
      'Report a concern or issue',
      'Quick service at your fingertips'
    ];
    y = drawFeatures(ctx, features, y);
    drawRoomBadge(ctx, cfg.locationName || 'Room', cfg.qrCode, y + 20);
    drawWaves(ctx);
    drawFooter(ctx);

    return new Promise(function (ok) { canvas.toBlob(ok, 'image/png', 1.0); });
  }

  /* ── Download Helper ───────────────────────────────────────────── */
  function downloadBlob(blob, filename) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }

  /* ── Sheet Generation (A4/A3) ──────────────────────────────────── */
  function generateSheet(blobs, format) {
    var cols = 2, rows = format === 'a3' ? 4 : 2;
    var perPage = cols * rows;
    var sheetW = format === 'a3' ? 3508 : 2480;
    var sheetH = format === 'a3' ? 4961 : 3508;
    var margin = 40, gap = 30;
    var cellW = Math.floor((sheetW - margin * 2 - gap * (cols - 1)) / cols);
    var cellH = Math.floor((sheetH - margin * 2 - gap * (rows - 1)) / rows);
    var cardAspect = W / H;
    var fitW, fitH;
    if (cellW / cellH > cardAspect) { fitH = cellH; fitW = Math.floor(fitH * cardAspect); }
    else { fitW = cellW; fitH = Math.floor(fitW / cardAspect); }
    var totalPages = Math.ceil(blobs.length / perPage);

    var loadPromises = blobs.map(function(blob) {
      return new Promise(function(ok) {
        var url = URL.createObjectURL(blob);
        var img = new Image();
        img.onload = function() { ok({ img: img, url: url }); };
        img.onerror = function() { ok({ img: null, url: url }); };
        img.src = url;
      });
    });

    return Promise.all(loadPromises).then(function(loaded) {
      var sheetPromises = [];
      for (var p = 0; p < totalPages; p++) {
        var canvas = document.createElement('canvas');
        canvas.width = sheetW; canvas.height = sheetH;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, sheetW, sheetH);

        for (var i = 0; i < perPage; i++) {
          var idx = p * perPage + i;
          if (idx >= loaded.length) break;
          if (!loaded[idx].img) continue;
          var col = i % cols, row = Math.floor(i / cols);
          var x = margin + col * (cellW + gap) + Math.floor((cellW - fitW) / 2);
          var y = margin + row * (cellH + gap) + Math.floor((cellH - fitH) / 2);
          ctx.drawImage(loaded[idx].img, x, y, fitW, fitH);
        }
        sheetPromises.push(new Promise(function(ok) { canvas.toBlob(function(b) { ok(b); }, 'image/png', 1.0); }));
      }
      for (var j = 0; j < loaded.length; j++) URL.revokeObjectURL(loaded[j].url);
      return Promise.all(sheetPromises);
    });
  }

  return {
    generateCard: generateCard, generateSheet: generateSheet,
    downloadBlob: downloadBlob, safeName: safeName,
    W: W, H: H, THEMES: THEMES
  };
})();
