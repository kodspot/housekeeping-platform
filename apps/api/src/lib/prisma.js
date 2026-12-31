'use strict';

const { PrismaClient } = require('@prisma/client');
const { safeErrorMessage } = require('./redact');

const isProduction = process.env.NODE_ENV === 'production';

const prisma = new PrismaClient({
  log: isProduction ? ['error'] : ['query', 'info', 'warn', 'error'],
  datasources: {
    db: {
      url: process.env.DATABASE_URL
    }
  }
});

async function connectWithRetry(logger, retries = 5, delay = 2000) {
  for (let i = 0; i < retries; i++) {
    try {
      await prisma.$connect();
      logger.info('✅ Database connected successfully');
      return;
    } catch (err) {
      logger.error({ reason: safeErrorMessage(err) }, `Database connection attempt ${i + 1} failed`);
      if (i === retries - 1) throw err;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

module.exports = { prisma, connectWithRetry };
