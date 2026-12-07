'use strict';
const config = require('./config');
let cached = null;
let cachedAt = 0;

function getDashboard(builder) {
  const now = Date.now();
  if (cached && now - cachedAt < config.dashboardCacheMs) return cached;
  cached = builder();
  cachedAt = now;
  return cached;
}
function invalidateDashboard() { cached = null; cachedAt = 0; }

module.exports = { getDashboard, invalidateDashboard };
