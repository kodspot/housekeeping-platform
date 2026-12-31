'use strict';

// In-memory stand-in for a photo bucket: store, read and delete one object.
// Tests only. Lets the app run in CI with no cloud account and no secrets.
const http = require('node:http');

function createFakeS3() {
  const objects = new Map();
  return http.createServer((req, res) => {
    const key = req.url.split('?')[0];
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        objects.set(key, { body: Buffer.concat(chunks), type: req.headers['content-type'] });
        res.writeHead(200, { ETag: '"fake"' }).end();
      });
    } else if (req.method === 'GET' && objects.has(key)) {
      const o = objects.get(key);
      res.writeHead(200, { 'Content-Type': o.type, 'Content-Length': o.body.length }).end(o.body);
    } else if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204).end();
    } else {
      res.writeHead(404, { 'Content-Type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code><Message>not found</Message></Error>');
    }
  });
}

if (require.main === module) createFakeS3().listen(process.env.FAKE_S3_PORT || 9090, '127.0.0.1');

module.exports = { createFakeS3 };
