'use strict';

// A person added without a joining date joined today (owner 2026-12-30). Without a date the
// month's counting takes them from the 1st: someone added on the 20th showed absences, or used
// up offs, for the 1st to the 19th. India date, stored as UTC midnight like a date typed on the form.

const { getISTDateStr, dateKeyToUtcMidnight } = require('../services/attendance-calendar');

const joinDate = (given) => (given ? new Date(given) : dateKeyToUtcMidnight(getISTDateStr()));

module.exports = { joinDate };
