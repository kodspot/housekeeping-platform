'use strict';

const path = require('path');
const { MAX_IMAGE_UPLOAD_BYTES, addUploadBudget } = require('../lib/upload-limits');

async function registerContentPlugins(fastify) {
  addUploadBudget(fastify); // before any upload body is read (bug S14)
  await fastify.register(require('@fastify/multipart'), {
    attachFieldsToBody: true,
    limits: {
      fileSize: MAX_IMAGE_UPLOAD_BYTES,
      files: 5,
      fields: 10
    }
  });

  await fastify.register(require('@fastify/static'), {
    root: path.join(__dirname, '..', '..', 'public'),
    prefix: '/',
    decorateReply: true
  });
}

module.exports = { registerContentPlugins };
