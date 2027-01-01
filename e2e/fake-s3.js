'use strict';

// In-memory stand-in for a photo bucket: store, read, list and delete objects.
// Tests only. Lets the app run in CI with no cloud account and no secrets.
//   versioned: true    a deleted key answers 404 with x-amz-delete-marker, as Amazon S3 with versions
//   fail: 403          every request answers this status (set or cleared while running: server.fail)
const http = require('node:http');
const crypto = require('node:crypto');

const PAGE = 2; // small pages, so every test that lists also tests paging

function createFakeS3({ versioned = false, fail = 0 } = {}) {
  const objects = new Map(); // '/bucket/key' -> { body, type, cache }
  const markers = new Set();
  const xml = (res, status, text, headers = {}) => res.writeHead(status, { 'Content-Type': 'application/xml', ...headers }).end(text);
  const remove = (key) => { objects.delete(key); if (versioned) markers.add(key); };

  function list(res, url) {
    const start = `${url.pathname.replace(/\/$/, '')}/`;
    const keys = [...objects.keys()].filter((k) => k.startsWith(start + (url.searchParams.get('prefix') || '')))
      .map((k) => k.slice(start.length)).sort().filter((k) => k > (url.searchParams.get('continuation-token') || ''));
    const page = keys.slice(0, PAGE);
    const rows = page.map((k) => {
      const o = objects.get(start + k);
      return `<Contents><Key>${k}</Key><Size>${o.body.length}</Size><ETag>"${o.etag}"</ETag><LastModified>${o.time.toISOString()}</LastModified></Contents>`;
    });
    const more = keys.length > PAGE;
    xml(res, 200, `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ''}${rows.join('')}</ListBucketResult>`);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fake');
    const key = decodeURIComponent(url.pathname);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      server.requests.push(`${req.method} ${key}`);
      if (server.fail) return xml(res, server.fail, '<Error><Code>Refused</Code><Message>refused</Message></Error>');
      const body = Buffer.concat(chunks);
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && objects.has(key)) return xml(res, 412, '<Error><Code>PreconditionFailed</Code><Message>exists</Message></Error>');
        markers.delete(key);
        objects.set(key, {
          body, type: req.headers['content-type'], cache: req.headers['cache-control'],
          etag: crypto.createHash('md5').update(body).digest('hex'), time: new Date()
        });
        return res.writeHead(200, { ETag: '"fake"' }).end();
      }
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') return list(res, url);
      if ((req.method === 'GET' || req.method === 'HEAD') && objects.has(key)) {
        const o = objects.get(key);
        res.writeHead(200, { 'Content-Type': o.type, 'Content-Length': o.body.length, ...(o.cache ? { 'Cache-Control': o.cache } : {}) });
        return res.end(req.method === 'HEAD' ? undefined : o.body);
      }
      if (req.method === 'POST' && url.searchParams.has('delete')) {
        for (const m of body.toString().matchAll(/<Key>([^<]+)<\/Key>/g)) remove(`${key.replace(/\/$/, '')}/${m[1]}`);
        return xml(res, 200, '<DeleteResult></DeleteResult>');
      }
      if (req.method === 'DELETE') {
        remove(key);
        return res.writeHead(204, versioned ? { 'x-amz-delete-marker': 'true' } : {}).end();
      }
      return xml(res, 404, req.method === 'HEAD' ? undefined : '<Error><Code>NoSuchKey</Code><Message>not found</Message></Error>',
        markers.has(key) ? { 'x-amz-delete-marker': 'true' } : {});
    });
  });
  return Object.assign(server, { objects, requests: [], fail });
}

if (require.main === module) createFakeS3().listen(process.env.FAKE_S3_PORT || 9090, '127.0.0.1');

module.exports = { createFakeS3 };
