'use strict';

/**
 * The off-site backup bucket, for infrastructure/backup-db.sh, restore-db.sh and backup-watch.yml.
 * They run it with `node -e`, so it may use installed packages only. Files are already encrypted.
 *   put <key>        stores stdin under this name
 *   get <key>        writes that file to stdout
 *   newest <prefix>  prints the name of the newest database copy under <prefix>/
 *   age <prefix>     prints how many minutes old it is ("none" when there is none)
 * Settings: BACKUP_S3_BUCKET, BACKUP_S3_KEY_ID, BACKUP_S3_SECRET (BACKUP_S3_ENDPOINT: tests only).
 */
const { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');

const { BACKUP_S3_BUCKET: Bucket, BACKUP_S3_KEY_ID, BACKUP_S3_SECRET, BACKUP_S3_ENDPOINT } = process.env;
const [action, name] = process.argv.slice(-2);

async function newest(client) {
  let found = null;
  let token;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: `${name}/db-`, ContinuationToken: token }));
    for (const o of page.Contents || []) {
      // The name carries the UTC time, so the last name is the newest copy.
      if (o.Key.endsWith('.dump.gpg') && (!found || o.Key > found.Key)) found = o;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return found;
}

async function main() {
  if (!Bucket || !BACKUP_S3_KEY_ID || !BACKUP_S3_SECRET) throw new Error('the backup store is not set');
  const client = new S3Client({
    region: 'ap-south-1', ...(BACKUP_S3_ENDPOINT ? { endpoint: BACKUP_S3_ENDPOINT, forcePathStyle: true } : {}),
    credentials: { accessKeyId: BACKUP_S3_KEY_ID, secretAccessKey: BACKUP_S3_SECRET }, maxAttempts: 5,
    requestHandler: { connectionTimeout: 10000, requestTimeout: 120000, throwOnRequestTimeout: true, socketTimeout: 120000 }
  });
  if (action === 'put') {
    // shortcut: the whole file in memory (7 MB today), upload in parts when dumps pass about 150 MB.
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const Body = Buffer.concat(chunks);
    if (!Body.length) throw new Error('nothing to store');
    await client.send(new PutObjectCommand({ Bucket, Key: name, Body, ContentType: 'application/octet-stream' }));
  } else if (action === 'get') {
    const res = await client.send(new GetObjectCommand({ Bucket, Key: name }));
    await require('node:stream/promises').pipeline(res.Body, process.stdout);
  } else if (action === 'newest' || action === 'age') {
    const o = await newest(client);
    if (action === 'age') console.log(o ? Math.round((Date.now() - o.LastModified.getTime()) / 60000) : 'none');
    else if (o) console.log(o.Key);
    else throw new Error('no off-site copy found');
  } else throw new Error('usage: backup-store.js put|get <key>, or newest|age <prefix>');
}

// The name only: this log can be public, and the store's own text can name the account.
main().catch((err) => { console.error(`backup store: ${err.name} (${err.$metadata?.httpStatusCode || err.code || "no answer"})`); process.exitCode = 1; });
