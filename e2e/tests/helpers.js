'use strict';

const path = require('node:path');
// sharp is the app's own image library; reuse it so test photos are real images.
const sharp = require(require.resolve('sharp', { paths: [path.join(__dirname, '..', '..', 'apps', 'api')] }));

const auth = (token) => ({ Authorization: `Bearer ${token}` });

// Today's date in India, the day the app files attendance and cleaning under.
const todayIST = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

// A real JPEG with the label written on it, as a multipart file part.
async function photo(label, width = 1200, height = 900) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#2a7f62"/>
    <text x="50%" y="50%" font-size="${Math.round(width / 12)}" fill="#fff" text-anchor="middle">${label}</text></svg>`;
  return { name: `${label}.jpg`, mimeType: 'image/jpeg', buffer: await sharp(Buffer.from(svg)).jpeg().toBuffer() };
}

// Playwright's multipart option takes one value per name; FormData allows several photos.
function form(fields, photos = []) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  for (const p of photos) fd.append('image', new File([p.buffer], p.name, { type: p.mimeType }));
  return fd;
}

// Fails with the server's own error text, so a broken step explains itself.
async function ok(response) {
  if (!response.ok()) throw new Error(`${response.url()} -> ${response.status()} ${await response.text()}`);
  return response.headers()['content-type']?.includes('json') ? response.json() : response.body();
}

module.exports = { auth, todayIST, photo, form, ok, sharp };
