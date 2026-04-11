/**
 * KODSPOT — Hospital QR Card Generator v2.0
 * 600 DPI A6 · Premium healthcare-themed print design
 * Used by admin-qr-print.html
 */
var HospitalQR = (function () {
  'use strict';

  /* ══════════════════════════════════════════════════════════════════════
   *  CONSTANTS — A6 at 600 DPI
   * ══════════════════════════════════════════════════════════════════════ */
  var W = 2480;
  var H = 3508;

  /* ── Hospital-Themed QR Card Themes ────────────────────────────────── */
  var THEMES = {
    medicalBlue: {
      id: 'medicalBlue', label: 'Medical Blue',
      headerBg: '#0F4C81', headerBgEnd: '#1B6AB0',
      bodyBg: '#F8FBFF',
      accent: '#0F4C81', accentLight: '#E3F0FF', accentMid: '#5B9BD5',
      titleColor: '#0F4C81',
      text: '#1E293B', textMuted: '#64748B', textLight: '#94A3B8',
      qrFrame: '#0F4C81', qrFrameLight: '#D0E3F7',
      footerBg: '#0C3D6B', footerBgEnd: '#1565A8',
      badgeBg: '#E3F0FF', badgeText: '#0F4C81',
      swatch: '#0F4C81'
    },
    teal: {
      id: 'teal', label: 'Kodspot Teal',
      headerBg: '#0D7377', headerBgEnd: '#0EA5A4',
      bodyBg: '#F0FDFA',
      accent: '#0EA5A4', accentLight: '#CCFBF1', accentMid: '#5EEAD4',
      titleColor: '#0D7377',
      text: '#1E293B', textMuted: '#64748B', textLight: '#94A3B8',
      qrFrame: '#0D7377', qrFrameLight: '#B2F5EA',
      footerBg: '#0A5E60', footerBgEnd: '#0EA5A4',
      badgeBg: '#CCFBF1', badgeText: '#0D7377',
      swatch: '#0EA5A4'
    },
    emerald: {
      id: 'emerald', label: 'Emerald Health',
      headerBg: '#15603E', headerBgEnd: '#1A7F64',
      bodyBg: '#F0FDF4',
      accent: '#1A7F64', accentLight: '#DCFCE7', accentMid: '#6EE7B7',
      titleColor: '#15603E',
      text: '#1E293B', textMuted: '#64748B', textLight: '#94A3B8',
      qrFrame: '#15603E', qrFrameLight: '#BBF7D0',
      footerBg: '#0F4D2E', footerBgEnd: '#1A7F64',
      badgeBg: '#DCFCE7', badgeText: '#15603E',
      swatch: '#1A7F64'
    },
    slate: {
      id: 'slate', label: 'Slate Professional',
      headerBg: '#1E293B', headerBgEnd: '#334155',
      bodyBg: '#F8FAFC',
      accent: '#334155', accentLight: '#F1F5F9', accentMid: '#94A3B8',
      titleColor: '#1E293B',
      text: '#1E293B', textMuted: '#64748B', textLight: '#94A3B8',
      qrFrame: '#334155', qrFrameLight: '#E2E8F0',
      footerBg: '#0F172A', footerBgEnd: '#334155',
      badgeBg: '#F1F5F9', badgeText: '#334155',
      swatch: '#334155'
    },
    purple: {
      id: 'purple', label: 'Royal Purple',
      headerBg: '#581C87', headerBgEnd: '#7C3AED',
      bodyBg: '#FAF5FF',
      accent: '#7C3AED', accentLight: '#F3E8FF', accentMid: '#C4B5FD',
      titleColor: '#581C87',
      text: '#1E293B', textMuted: '#64748B', textLight: '#94A3B8',
      qrFrame: '#581C87', qrFrameLight: '#E9D5FF',
      footerBg: '#3B0764', footerBgEnd: '#7C3AED',
      badgeBg: '#F3E8FF', badgeText: '#581C87',
      swatch: '#7C3AED'
    },
    coral: {
      id: 'coral', label: 'Warm Coral',
      headerBg: '#B84024', headerBgEnd: '#E07B5B',
      bodyBg: '#FFFAF8',
      accent: '#DC6843', accentLight: '#FFF0EB', accentMid: '#FDBA74',
      titleColor: '#B84024',
      text: '#1E293B', textMuted: '#64748B', textLight: '#94A3B8',
      qrFrame: '#B84024', qrFrameLight: '#FED7AA',
      footerBg: '#922710', footerBgEnd: '#E07B5B',
      badgeBg: '#FFF0EB', badgeText: '#B84024',
      swatch: '#E07B5B'
    }
  };

  var T = THEMES.medicalBlue; // active theme (set per render)

  /* ══════════════════════════════════════════════════════════════════════
   *  UTILITIES
   * ══════════════════════════════════════════════════════════════════════ */
  function rr(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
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
      var i = new Image();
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

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: BACKGROUND
   * ══════════════════════════════════════════════════════════════════════ */
  function drawBackground(ctx) {
    ctx.fillStyle = T.bodyBg;
    ctx.fillRect(0, 0, W, H);

    // Subtle grid pattern
    ctx.globalAlpha = 0.025;
    ctx.strokeStyle = T.accent;
    ctx.lineWidth = 1;
    var step = 60;
    for (var x = 0; x < W; x += step) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    }
    for (var y = 0; y < H; y += step) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Faint medical cross watermarks
    drawCross(ctx, W * 0.15, H * 0.42, 120, T.accent, 0.018);
    drawCross(ctx, W * 0.85, H * 0.42, 120, T.accent, 0.018);
    drawCross(ctx, W * 0.5, H * 0.88, 100, T.accent, 0.015);
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: OUTER BORDER
   * ══════════════════════════════════════════════════════════════════════ */
  function drawBorder(ctx) {
    ctx.strokeStyle = T.accent;
    ctx.lineWidth = 8;
    rr(ctx, 30, 30, W - 60, H - 60, 40);
    ctx.stroke();

    ctx.strokeStyle = T.accentMid;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.25;
    rr(ctx, 52, 52, W - 104, H - 104, 32);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: MEDICAL CROSS helper
   * ══════════════════════════════════════════════════════════════════════ */
  function drawCross(ctx, x, y, sz, color, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha || 1;
    ctx.fillStyle = color;
    var arm = sz * 0.35;
    rr(ctx, x - sz / 2, y - arm / 2, sz, arm, arm * 0.25);
    ctx.fill();
    rr(ctx, x - arm / 2, y - sz / 2, arm, sz, arm * 0.25);
    ctx.fill();
    ctx.restore();
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: HEADER — gradient band with curved bottom, logo + org name
   * ══════════════════════════════════════════════════════════════════════ */
  async function drawHeader(ctx, cfg) {
    var headerH = 520;
    var cx = W / 2;

    // Gradient background
    var g = ctx.createLinearGradient(0, 0, W, 0);
    g.addColorStop(0, T.headerBg);
    g.addColorStop(0.5, T.headerBgEnd);
    g.addColorStop(1, T.headerBg);
    ctx.fillStyle = g;

    // Shaped header with curved bottom edge
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(W, 0);
    ctx.lineTo(W, headerH - 60);
    ctx.quadraticCurveTo(W * 0.75, headerH + 15, cx, headerH - 5);
    ctx.quadraticCurveTo(W * 0.25, headerH + 15, 0, headerH - 60);
    ctx.closePath();
    ctx.fill();

    // Subtle noise overlay on header
    ctx.globalAlpha = 0.04;
    ctx.fillStyle = '#FFFFFF';
    for (var i = 0; i < 200; i++) {
      var px = Math.random() * W;
      var py = Math.random() * headerH;
      ctx.beginPath();
      ctx.arc(px, py, Math.random() * 3 + 0.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Decorative medical crosses
    drawCross(ctx, 140, 80, 56, '#FFFFFF', 0.12);
    drawCross(ctx, W - 140, 80, 56, '#FFFFFF', 0.12);
    drawCross(ctx, 220, headerH - 140, 36, '#FFFFFF', 0.06);
    drawCross(ctx, W - 220, headerH - 140, 36, '#FFFFFF', 0.06);

    var y = 110;
    var logoSz = 150;
    var logoLoaded = false;

    // Try to load organization logo
    if (cfg.logoUrl) {
      var logoImg = await loadImg(cfg.logoUrl);
      if (logoImg) {
        logoLoaded = true;
        // White circle frame
        ctx.fillStyle = '#FFFFFF';
        ctx.beginPath();
        ctx.arc(cx, y + logoSz / 2, logoSz / 2 + 10, 0, Math.PI * 2);
        ctx.fill();
        // Accent ring
        ctx.strokeStyle = 'rgba(255,255,255,0.4)';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.arc(cx, y + logoSz / 2, logoSz / 2 + 14, 0, Math.PI * 2);
        ctx.stroke();
        // Clip circle and draw logo
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, y + logoSz / 2, logoSz / 2, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(logoImg, cx - logoSz / 2, y, logoSz, logoSz);
        ctx.restore();
        y += logoSz + 40;
      }
    }

    if (!logoLoaded) {
      // Fallback: white circle with type initial
      var typeInitials = { HOSPITAL: 'H', HOTEL: '🏨', HOSTEL: '🏠', OFFICE: '🏢', OTHER: '★' };
      var fallbackChar = (cfg.orgType && typeInitials[cfg.orgType.toUpperCase()]) || cfg.orgName ? cfg.orgName.charAt(0).toUpperCase() : 'H';
      ctx.fillStyle = 'rgba(255,255,255,0.15)';
      ctx.beginPath();
      ctx.arc(cx, y + logoSz / 2, logoSz / 2 + 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath();
      ctx.arc(cx, y + logoSz / 2, logoSz / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = T.headerBg;
      ctx.font = 'bold 90px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(fallbackChar, cx, y + logoSz / 2 + 2);
      y += logoSz + 40;
    }

    // Organization name
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 72px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    var orgName = truncText(ctx, (cfg.orgName || 'Hospital').toUpperCase(), W - 260);

    // Text shadow for readability
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.25)';
    ctx.shadowBlur = 8;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(orgName, cx, y);
    ctx.restore();

    return headerH + 20;
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: SERVICE BADGE — pill shape with title
   * ══════════════════════════════════════════════════════════════════════ */
  function drawServiceBadge(ctx, title, startY) {
    var cx = W / 2;
    var y = startY + 50;

    ctx.font = 'bold 60px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    var txt = title.toUpperCase();
    var tw = ctx.measureText(txt).width;
    var pw = tw + 130;
    var ph = 100;

    // Badge background
    ctx.fillStyle = T.badgeBg;
    rr(ctx, (W - pw) / 2, y - ph / 2, pw, ph, ph / 2);
    ctx.fill();

    // Badge border
    ctx.strokeStyle = T.accent;
    ctx.lineWidth = 3;
    rr(ctx, (W - pw) / 2, y - ph / 2, pw, ph, ph / 2);
    ctx.stroke();

    // Badge text
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = T.badgeText;
    ctx.fillText(txt, cx, y);

    return y + ph / 2 + 35;
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: DIVIDER — thin lines with center diamond
   * ══════════════════════════════════════════════════════════════════════ */
  function drawDivider(ctx, y, w) {
    var cx = W / 2;
    w = w || 600;

    ctx.strokeStyle = T.accentMid;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.35;
    ctx.beginPath(); ctx.moveTo(cx - w / 2, y); ctx.lineTo(cx - 14, y); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx + 14, y); ctx.lineTo(cx + w / 2, y); ctx.stroke();
    ctx.globalAlpha = 1;

    // Center diamond
    ctx.fillStyle = T.accent;
    ctx.beginPath();
    ctx.moveTo(cx, y - 9); ctx.lineTo(cx + 9, y);
    ctx.lineTo(cx, y + 9); ctx.lineTo(cx - 9, y);
    ctx.closePath(); ctx.fill();

    return y + 45;
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: QR CODE — white box with accent border + L-bracket corners
   * ══════════════════════════════════════════════════════════════════════ */
  async function drawQR(ctx, qrSvg, startY) {
    var cx = W / 2;
    var qrSz = 1300;
    var pad = 80;
    var boxSz = qrSz + pad * 2; // 1360
    var bx = (W - boxSz) / 2;
    var by = startY;

    // Drop shadow
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.06)';
    ctx.shadowBlur = 30;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = '#FFFFFF';
    rr(ctx, bx, by, boxSz, boxSz, 28);
    ctx.fill();
    ctx.restore();

    // Outer accent border
    ctx.strokeStyle = T.qrFrame;
    ctx.lineWidth = 5;
    rr(ctx, bx, by, boxSz, boxSz, 28);
    ctx.stroke();

    // Inner fine border
    ctx.strokeStyle = T.qrFrameLight;
    ctx.lineWidth = 1.5;
    rr(ctx, bx + 18, by + 18, boxSz - 36, boxSz - 36, 20);
    ctx.stroke();

    // L-bracket corner accents
    var cl = 70, co = 10;
    ctx.strokeStyle = T.accent;
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';

    // Top-left
    ctx.beginPath();
    ctx.moveTo(bx + co, by + co + cl);
    ctx.lineTo(bx + co, by + co);
    ctx.lineTo(bx + co + cl, by + co);
    ctx.stroke();
    // Top-right
    ctx.beginPath();
    ctx.moveTo(bx + boxSz - co - cl, by + co);
    ctx.lineTo(bx + boxSz - co, by + co);
    ctx.lineTo(bx + boxSz - co, by + co + cl);
    ctx.stroke();
    // Bottom-left
    ctx.beginPath();
    ctx.moveTo(bx + co, by + boxSz - co - cl);
    ctx.lineTo(bx + co, by + boxSz - co);
    ctx.lineTo(bx + co + cl, by + boxSz - co);
    ctx.stroke();
    // Bottom-right
    ctx.beginPath();
    ctx.moveTo(bx + boxSz - co - cl, by + boxSz - co);
    ctx.lineTo(bx + boxSz - co, by + boxSz - co);
    ctx.lineTo(bx + boxSz - co, by + boxSz - co - cl);
    ctx.stroke();

    ctx.lineCap = 'butt';

    // QR code image
    var qrImg = await loadQrImage(qrSvg);
    if (qrImg) {
      ctx.drawImage(qrImg, bx + pad, by + pad, qrSz, qrSz);
    }

    // "SCAN ME" label with upward caret
    var labelY = by + boxSz + 55;

    ctx.strokeStyle = T.accent;
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx - 18, labelY - 34);
    ctx.lineTo(cx, labelY - 48);
    ctx.lineTo(cx + 18, labelY - 34);
    ctx.stroke();
    ctx.lineCap = 'butt';

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = T.accent;
    ctx.font = 'bold 58px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillText('SCAN ME', cx, labelY);

    return labelY + 55;
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: FEATURE BULLETS — rounded card with checkmark items
   * ══════════════════════════════════════════════════════════════════════ */
  function drawFeatures(ctx, features, startY) {
    var y = startY + 25;
    var cardW = 1760;
    var rowH = 100;
    var padTop = 46, padBot = 36;
    var cardH = features.length * rowH + padTop + padBot;
    var cardX = (W - cardW) / 2;

    // Card background
    ctx.fillStyle = T.accentLight;
    rr(ctx, cardX, y, cardW, cardH, 22);
    ctx.fill();

    // Card border
    ctx.strokeStyle = T.qrFrameLight;
    ctx.lineWidth = 1.5;
    rr(ctx, cardX, y, cardW, cardH, 22);
    ctx.stroke();

    var fy = y + padTop;
    for (var i = 0; i < features.length; i++) {
      var bx = cardX + 72;

      // Checkmark circle
      ctx.fillStyle = T.accent;
      ctx.beginPath();
      ctx.arc(bx, fy + 8, 20, 0, Math.PI * 2);
      ctx.fill();

      // Checkmark icon
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(bx - 8, fy + 8);
      ctx.lineTo(bx - 2, fy + 15);
      ctx.lineTo(bx + 10, fy);
      ctx.stroke();
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'miter';

      // Feature text
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = T.text;
      ctx.font = '500 56px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillText(features[i], bx + 52, fy + 8);

      fy += rowH;
    }

    return y + cardH + 30;
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: LOCATION / ROOM NAME
   * ══════════════════════════════════════════════════════════════════════ */
  function drawLocation(ctx, name, qrCode, startY) {
    var cx = W / 2;
    var y = drawDivider(ctx, startY, 800);
    y += 15;

    // Location name
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = T.titleColor;
    ctx.font = 'bold 92px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    var dn = truncText(ctx, name, W - 280);
    ctx.fillText(dn, cx, y);
    y += 68;

    // QR code text
    if (qrCode) {
      ctx.fillStyle = T.textMuted;
      ctx.font = '600 48px "SFMono-Regular", "Cascadia Code", Consolas, monospace';
      ctx.fillText('Code: ' + qrCode, cx, y);
      y += 56;
    }

    return y;
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: INSTRUCTION TEXT
   * ══════════════════════════════════════════════════════════════════════ */
  function drawInstruction(ctx, startY) {
    var cx = W / 2;
    var y = startY + 55;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = T.textLight;
    ctx.font = 'italic 42px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillText('Place this card at the location for easy scanning', cx, y);

    // Decorative short accent line
    y += 55;
    ctx.strokeStyle = T.accentMid;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.2;
    ctx.beginPath();
    ctx.moveTo(cx - 180, y);
    ctx.lineTo(cx + 180, y);
    ctx.stroke();
    ctx.globalAlpha = 1;

    return y + 20;
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DRAW: FOOTER — subtle thin bar at bottom
   * ══════════════════════════════════════════════════════════════════════ */
  function drawFooter(ctx) {
    var fH = 90;
    var fTop = H - fH;
    var cx = W / 2;

    // Subtle gradient bar
    var g = ctx.createLinearGradient(0, fTop, W, H);
    g.addColorStop(0, T.footerBg);
    g.addColorStop(1, T.footerBgEnd);

    // Slightly curved top
    ctx.beginPath();
    ctx.moveTo(0, H);
    ctx.lineTo(0, fTop + 20);
    ctx.quadraticCurveTo(cx, fTop - 8, W, fTop + 20);
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fillStyle = g;
    ctx.fill();

    // Small "Powered by Kodspot" text
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.font = '400 26px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillText('Powered by Kodspot', cx, H - fH / 2 + 10);
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  GENERATE CARD — main entry point
   *
   *  cfg = {
   *    theme:        'medicalBlue' | 'teal' | 'emerald' | 'slate' | 'purple' | 'coral',
   *    orgName:      'City Hospital',
   *    orgType:      'HOSPITAL',
   *    logoUrl:      '/api/images/uploads/orgId/logo.webp?token=...',
   *    serviceTitle: 'Housekeeping',
   *    locationName: 'Room 101',
   *    qrCode:       'A1B2C3D4',
   *    qrSvg:        '<svg ...>',
   *    features:     ['Raise a cleaning request', 'Report a concern', 'Get quick assistance']
   *  }
   * ══════════════════════════════════════════════════════════════════════ */
  async function generateCard(cfg) {
    if (!cfg.qrSvg) return null;
    T = THEMES[cfg.theme] || THEMES.medicalBlue;

    var canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext('2d');

    // Layer 1: background + border
    drawBackground(ctx);
    drawBorder(ctx);

    // Layer 2: header with logo + org name
    var y = await drawHeader(ctx, cfg);

    // Layer 3: service title badge
    y = drawServiceBadge(ctx, cfg.serviceTitle || 'Housekeeping', y);

    // Layer 4: divider
    y = drawDivider(ctx, y, 600);

    // Layer 5: QR code
    y = await drawQR(ctx, cfg.qrSvg, y);

    // Layer 6: feature bullets
    var features = cfg.features || [
      'Raise a cleaning request',
      'Report a concern',
      'Get quick assistance'
    ];
    y = drawFeatures(ctx, features, y);

    // Layer 7: location / room name
    y = drawLocation(ctx, cfg.locationName || 'Room', cfg.qrCode, y);

    // Layer 8: instruction text
    drawInstruction(ctx, y);

    // Layer 9: footer
    drawFooter(ctx);

    return new Promise(function (ok) { canvas.toBlob(ok, 'image/png', 1.0); });
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  DOWNLOAD HELPER
   * ══════════════════════════════════════════════════════════════════════ */
  function downloadBlob(blob, filename) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  PDF-LIKE SHEET GENERATION — A4 (4 cards) & A3 (8 cards)
   *  Creates a single PNG image with cards arranged in a grid.
   *  A4 portrait = 2 cols × 2 rows = 4 cards
   *  A3 portrait = 2 cols × 4 rows = 8 cards
   * ══════════════════════════════════════════════════════════════════════ */

  // A4 at 300 DPI = 2480 × 3508 (same as A6 at 600 DPI, coincidentally)
  // But for PRINT quality: A4 at 300 DPI = 2480 × 3508
  // A3 at 300 DPI = 3508 × 4960
  // Each A6 card in the grid is scaled to fit

  function generateSheet(blobs, format) {
    // format: 'a4' (4 cards, 2×2) or 'a3' (8 cards, 2×4)
    var cols = 2;
    var rows = format === 'a3' ? 4 : 2;
    var perPage = cols * rows;

    // Sheet dimensions at 300 DPI
    var sheetW, sheetH;
    if (format === 'a3') {
      sheetW = 3508; sheetH = 4961; // A3 portrait at 300 DPI
    } else {
      sheetW = 2480; sheetH = 3508; // A4 portrait at 300 DPI
    }

    var margin = 40;
    var gap = 30;
    var cellW = Math.floor((sheetW - margin * 2 - gap * (cols - 1)) / cols);
    var cellH = Math.floor((sheetH - margin * 2 - gap * (rows - 1)) / rows);

    // Aspect ratio of A6 card
    var cardAspect = W / H;
    var fitW, fitH;
    if (cellW / cellH > cardAspect) {
      fitH = cellH;
      fitW = Math.floor(fitH * cardAspect);
    } else {
      fitW = cellW;
      fitH = Math.floor(fitW / cardAspect);
    }

    var pages = [];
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
        canvas.width = sheetW;
        canvas.height = sheetH;
        var ctx = canvas.getContext('2d');

        // White background
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, sheetW, sheetH);

        // Thin border
        ctx.strokeStyle = '#E2E8F0';
        ctx.lineWidth = 2;
        ctx.strokeRect(10, 10, sheetW - 20, sheetH - 20);

        for (var i = 0; i < perPage; i++) {
          var idx = p * perPage + i;
          if (idx >= loaded.length) break;
          var item = loaded[idx];
          if (!item.img) continue;

          var col = i % cols;
          var row = Math.floor(i / cols);
          var x = margin + col * (cellW + gap) + Math.floor((cellW - fitW) / 2);
          var y = margin + row * (cellH + gap) + Math.floor((cellH - fitH) / 2);

          ctx.drawImage(item.img, x, y, fitW, fitH);

          // Light border around each card
          ctx.strokeStyle = '#CBD5E1';
          ctx.lineWidth = 1;
          ctx.strokeRect(x, y, fitW, fitH);
        }

        sheetPromises.push(new Promise(function(ok) {
          canvas.toBlob(function(blob) { ok(blob); }, 'image/png', 1.0);
        }));
      }

      // Clean up blob URLs
      for (var j = 0; j < loaded.length; j++) URL.revokeObjectURL(loaded[j].url);

      return Promise.all(sheetPromises);
    });
  }

  /* ══════════════════════════════════════════════════════════════════════
   *  PUBLIC API
   * ══════════════════════════════════════════════════════════════════════ */
  return {
    generateCard: generateCard,
    generateSheet: generateSheet,
    downloadBlob: downloadBlob,
    safeName: safeName,
    W: W,
    H: H,
    THEMES: THEMES
  };
})();
