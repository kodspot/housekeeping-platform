'use strict';

const crypto = require('crypto');
const { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } = require('@aws-sdk/client-s3');
const sharp = require('sharp');
const { safeErrorMessage } = require('./redact');

// Photos are decoded inside the app's 400 MB container, up to four at once. One libvips thread per
// image roughly halves decode memory (measured: 48 MP PNG 103 -> 46 MB, 256 MP PNG 243 -> 90 MB).
sharp.concurrency(1);
// A PNG or WebP costs memory by its pixel count; a JPEG shrinks while it loads (256 MP: 28 MB), so
// only other formats get a 50 MP limit, above a 48 MP phone photo (bug M2). Beyond it the decode is refused.
const NON_JPEG_PIXEL_LIMIT = 50 * 1000 * 1000;
const isJpeg = (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

const BUCKET_NAME = process.env.R2_BUCKET_NAME;

// Any S3-compatible bucket. With neither variable set this is Cloudflare R2, as before.
// S3_ENDPOINT + S3_REGION move photos elsewhere (e.g. AWS S3 Mumbai:
// https://s3.ap-south-1.amazonaws.com + ap-south-1) and point tests at a local fake.
const r2Client = new S3Client({
  region: process.env.S3_REGION || 'auto',
  endpoint: process.env.S3_ENDPOINT || `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
  maxAttempts: 3,
  // Without time-outs, a bucket that accepts the connection but never answers held each request
  // (and its photo in memory) open for ever. The request time-out ends when the bucket's answer
  // starts, so a photo streaming slowly to a phone is never cut off. S3_REQUEST_TIMEOUT_MS: tests only.
  requestHandler: {
    connectionTimeout: 5000,
    requestTimeout: parseInt(process.env.S3_REQUEST_TIMEOUT_MS, 10) || 30000,
    throwOnRequestTimeout: true,
  },
});

let logger = { warn: console.warn, error: console.error, info: console.log };

function setLogger(l) {
  logger = l;
}

async function uploadToR2(buffer, mimetype, orgId) {
  // Auto-apply EXIF orientation, compress and convert to WebP for optimal delivery
  try {
    buffer = await sharp(buffer, isJpeg(buffer) ? {} : { limitInputPixels: NON_JPEG_PIXEL_LIMIT })
      .rotate() // Auto-rotate based on EXIF orientation data (fixes portrait photos)
      .resize(800, 800, { fit: 'inside', withoutEnlargement: true }) // phones send this size (public/js/photo-shrink.js)
      .webp({ quality: 80 })
      .toBuffer();
    mimetype = 'image/webp';
  } catch (e) {
    // If sharp fails (corrupt image edge case), upload original
    if (mimetype === 'image/svg+xml') {
      // Never store an SVG as it is: it can carry script. Only its plain-picture copy is kept.
      const err = new Error('This SVG could not be read as a picture. Use a PNG or JPEG logo.');
      err.statusCode = 400;
      err.expose = true; // written for the admin: shown as it is (errors.js)
      throw err;
    }
    logger.warn({ reason: safeErrorMessage(e) }, 'sharp compression failed, uploading original');
  }

  const ext = mimetype === 'image/png' ? '.png' :
    mimetype === 'image/webp' ? '.webp' : '.jpg';
  const key = `uploads/${orgId}/${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
  const command = new PutObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
    Body: buffer,
    ContentType: mimetype,
    CacheControl: 'public, max-age=31536000, immutable',
  });
  await r2Client.send(command);
  // Return API-relative path — images are served privately through /images/ proxy
  return `/images/${key}`;
}

async function getFromR2(key) {
  const command = new GetObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
  });
  return r2Client.send(command);
}

async function deleteFromR2(imageUrl) {
  if (!imageUrl) return;
  // Extract R2 key from stored path: /images/uploads/orgId/file.webp
  let key = imageUrl;
  if (key.startsWith('/images/')) key = key.slice(8);
  if (!key || !key.startsWith('uploads/')) return;
  const command = new DeleteObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
  });
  await r2Client.send(command);
}

/**
 * Bulk-delete all R2 objects under uploads/{orgId}/.
 * Used during tenant data reset. Non-critical — failures are logged, not thrown.
 * Returns count of deleted objects.
 */
async function bulkDeleteByPrefix(orgId) {
  const prefix = `uploads/${orgId}/`;
  let deleted = 0;
  let continuationToken;

  try {
    do {
      const listCmd = new ListObjectsV2Command({
        Bucket: BUCKET_NAME,
        Prefix: prefix,
        MaxKeys: 1000,
        ContinuationToken: continuationToken,
      });
      const listRes = await r2Client.send(listCmd);
      const objects = listRes.Contents || [];

      if (objects.length > 0) {
        const delCmd = new DeleteObjectsCommand({
          Bucket: BUCKET_NAME,
          Delete: { Objects: objects.map(o => ({ Key: o.Key })), Quiet: true },
        });
        await r2Client.send(delCmd);
        deleted += objects.length;
      }

      continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
    } while (continuationToken);

    logger.info(`[r2-cleanup] Deleted ${deleted} objects for org prefix ${prefix}`);
  } catch (err) {
    logger.error(`[r2-cleanup] Failed to bulk-delete prefix ${prefix}: ${err.message} (deleted ${deleted} so far)`);
  }

  return deleted;
}

module.exports = { r2Client, uploadToR2, getFromR2, deleteFromR2, bulkDeleteByPrefix, setLogger };
