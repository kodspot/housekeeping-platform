'use strict';

// IMPROVEMENTS O6: while a deploy restarts the app (a few seconds), Caddy answered every request
// with an error at once. With lb_try_duration it keeps trying the app for a while instead, so a
// page load or a phone's request during a deploy waits a few seconds and then succeeds.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('Caddy keeps trying the app for a while when it is restarting', () => {
  const caddy = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'infrastructure', 'Caddyfile'), 'utf8');
  const proxy = caddy.match(/reverse_proxy 127\.0\.0\.1:3000 \{([\s\S]*?)\n\s*\}/);
  assert.ok(proxy, 'the app proxy block exists');
  const duration = proxy[1].match(/lb_try_duration (\d+)s/);
  assert.ok(duration, 'lb_try_duration is set');
  assert.ok(Number(duration[1]) >= 20 && Number(duration[1]) <= 60, 'long enough for a restart, short enough to give up');
  assert.match(proxy[1], /lb_try_interval \d+ms/);
});
