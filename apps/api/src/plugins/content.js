'use strict';

const path = require('path');
const { MAX_IMAGE_UPLOAD_BYTES } = require('../lib/upload-limits');

async function registerContentPlugins(fastify) {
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
