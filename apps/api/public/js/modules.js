/* ========================================================================
   KODSPOT — Module Registry (Single Source of Truth)
   Every page imports this. Adding a module = adding one entry here.
   ======================================================================== */
'use strict';
window.MOD_REGISTRY = {
  hk: {
    label: 'Housekeeping', icon: '🧹', color: '#1a7f64',
    desc: 'Cleaning, maintenance & room upkeep',
    category: 'facilities',
    qrBehavior: 'room',
    roles: [
      { key: 'admin', label: 'Admin', icon: '🔑', desc: 'Manage facility, workers, locations & reports', page: 'admin-login' },
      { key: 'supervisor', label: 'Supervisor', icon: '👷', desc: 'Scan QR, record cleaning & manage tickets', page: 'supervisor-login' }
    ]
  },
  ele: {
    label: 'Electrical', icon: '⚡', color: '#d97706',
    desc: 'Electrical maintenance & inspections',
    category: 'facilities',
    qrBehavior: 'room',
    roles: [
      { key: 'admin', label: 'Admin', icon: '🔑', desc: 'Manage electrical maintenance & staff', page: 'admin-login' },
      { key: 'engineer', label: 'Engineer', icon: '🔧', desc: 'Handle electrical tasks & inspections', page: 'supervisor-login' }
    ]
  },
  civil: {
    label: 'Civil', icon: '🏗️', color: '#6366f1',
    desc: 'Civil & structural maintenance',
    category: 'facilities',
    qrBehavior: 'room',
    roles: [
      { key: 'admin', label: 'Admin', icon: '🔑', desc: 'Manage civil maintenance operations', page: 'admin-login' },
      { key: 'engineer', label: 'Engineer', icon: '🏗️', desc: 'Handle civil tasks & inspections', page: 'supervisor-login' }
    ]
  },
  asset: {
    label: 'Assets', icon: '📦', color: '#0891b2',
    desc: 'Asset tracking & management',
    category: 'facilities',
    qrBehavior: 'room',
    roles: [
      { key: 'admin', label: 'Admin', icon: '🔑', desc: 'Track & manage facility assets', page: 'admin-login' },
      { key: 'manager', label: 'Manager', icon: '📋', desc: 'Handle asset tasks & audits', page: 'supervisor-login' }
    ]
  },
  complaints: {
    label: 'Complaints', icon: '📝', color: '#e11d48',
    desc: 'Guest & facility complaint management',
    category: 'general',
    qrBehavior: 'room',
    roles: [
      { key: 'admin', label: 'Admin', icon: '🔑', desc: 'Manage & resolve complaints', page: 'admin-login' }
    ]
  },
  nursing: {
    label: 'Nursing', icon: '🏥', color: '#7c3aed',
    desc: 'Hospital hygiene & nurse-reported issues',
    category: 'healthcare',
    qrBehavior: 'floor',
    roles: [
      { key: 'admin', label: 'Admin', icon: '🔑', desc: 'Manage nursing reports & assignments', page: 'admin-login' }
    ]
  }
};

/* Helpers — call these instead of rebuilding maps everywhere */
window.MOD = {
  /** Get all module keys */
  keys: function() { return Object.keys(window.MOD_REGISTRY); },

  /** Get meta for a module (with safe fallback) */
  get: function(key) { return window.MOD_REGISTRY[key] || { label: key, icon: '📋', color: '#64748b', desc: '', category: 'other', qrBehavior: 'room', roles: [] }; },

  /** Icon + label string, e.g. "🧹 Housekeeping" */
  nameOf: function(key) { var m = this.get(key); return m.icon + ' ' + m.label; },

  /** Just the icon */
  iconOf: function(key) { return this.get(key).icon; },

  /** Just the label */
  labelOf: function(key) { return this.get(key).label; },

  /** Color */
  colorOf: function(key) { return this.get(key).color; },

  /** Check if valid */
  isValid: function(key) { return !!window.MOD_REGISTRY[key]; },

  /** Filter modules by category */
  byCategory: function(cat) {
    var result = {};
    var keys = this.keys();
    for (var i = 0; i < keys.length; i++) {
      if (window.MOD_REGISTRY[keys[i]].category === cat) result[keys[i]] = window.MOD_REGISTRY[keys[i]];
    }
    return result;
  },

  /** Get category label */
  categoryLabel: function(cat) {
    var labels = { facilities: 'Facility Services', healthcare: 'Healthcare', general: 'General', other: 'Other' };
    return labels[cat] || cat.charAt(0).toUpperCase() + cat.slice(1);
  },

  /** Get unique categories in order */
  categories: function() {
    var seen = {}; var cats = [];
    var order = ['facilities', 'healthcare', 'general', 'other'];
    var keys = this.keys();
    for (var i = 0; i < keys.length; i++) {
      var c = window.MOD_REGISTRY[keys[i]].category || 'other';
      if (!seen[c]) { seen[c] = true; cats.push(c); }
    }
    cats.sort(function(a, b) { return (order.indexOf(a) === -1 ? 99 : order.indexOf(a)) - (order.indexOf(b) === -1 ? 99 : order.indexOf(b)); });
    return cats;
  },

  /** Build HTML checkboxes grouped by category (for super admin) */
  buildCheckboxes: function(containerId) {
    var cats = this.categories();
    var html = '';
    for (var c = 0; c < cats.length; c++) {
      var cat = cats[c];
      var mods = this.byCategory(cat);
      var modKeys = Object.keys(mods);
      html += '<div class="mod-cat-group">' +
        '<div class="mod-cat-label">' + this.categoryLabel(cat) + '</div>' +
        '<div class="mod-cat-items">';
      for (var i = 0; i < modKeys.length; i++) {
        var k = modKeys[i];
        var m = mods[k];
        html += '<label class="mod-toggle">' +
          '<input type="checkbox" value="' + k + '"' + (k === 'hk' ? ' checked' : '') + '>' +
          '<span class="mod-chip" style="--mc:' + m.color + '">' + m.icon + ' ' + m.label + '</span>' +
        '</label>';
      }
      html += '</div></div>';
    }
    var el = document.getElementById(containerId);
    if (el) el.innerHTML = html;
  }
};
