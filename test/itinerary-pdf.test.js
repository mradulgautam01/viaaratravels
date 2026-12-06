const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

test('itinerary PDF upload validates, stores, and deletes PDFs', async t => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'viaara-itinerary-pdf-')
  );
  const uploadDir = path.join(tempDir, 'uploads');

  const previousStorage = process.env.STORAGE;
  const previousUploadDir = process.env.LOCAL_UPLOAD_DIR;

  process.env.STORAGE = 'local';
  process.env.LOCAL_UPLOAD_DIR = uploadDir;

  const storagePath = require.resolve('../lib/storage');
  const routePath = require.resolve('../routes/upload');

  delete require.cache[routePath];
  delete require.cache[storagePath];

  const uploadRouter = require('../routes/upload');

  const app = express();
  let authorized = true;

  app.use(express.json());

  app.use((req, res, next) => {
    req.session = { isAdmin: authorized };
    next();
  });

  app.use('/api/upload', (req, res, next) => {
    if (!req.session.isAdmin) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
  }, uploadRouter);

  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));

  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));

    fs.rmSync(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100
    });

    delete require.cache[routePath];
    delete require.cache[storagePath];

    if (previousStorage === undefined) {
      delete process.env.STORAGE;
    } else {
      process.env.STORAGE = previousStorage;
    }

    if (previousUploadDir === undefined) {
      delete process.env.LOCAL_UPLOAD_DIR;
    } else {
      process.env.LOCAL_UPLOAD_DIR = previousUploadDir;
    }
  });

  const validPdf = Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF'
  );

  async function uploadPdf(buffer, mime = 'application/pdf', filename = 'itinerary.pdf') {
    const form = new FormData();
    form.append('pdf', new Blob([buffer], { type: mime }), filename);

    return fetch(`${baseUrl}/api/upload/itinerary-pdf`, {
      method: 'POST',
      body: form
    });
  }

  await t.test('uploads and stores a valid PDF', async () => {
    const response = await uploadPdf(validPdf);

    assert.equal(response.status, 200);

    const result = await response.json();

    assert.match(result.url, /^\/uploads\/trip-itineraries\/[a-f0-9-]+\.pdf$/i);
    assert.equal(result.filename, 'itinerary.pdf');
    assert.equal(result.size, validPdf.length);

    const savedPath = path.join(
      uploadDir,
      'trip-itineraries',
      path.basename(result.url)
    );

    assert.equal(fs.existsSync(savedPath), true);
    assert.deepEqual(fs.readFileSync(savedPath), validPdf);
  });

  await t.test('rejects a non-PDF extension', async () => {
    const response = await uploadPdf(validPdf, 'application/pdf', 'itinerary.txt');
    assert.equal(response.status, 415);
  });

  await t.test('rejects a MIME type mismatch', async () => {
    const response = await uploadPdf(validPdf, 'text/plain', 'itinerary.pdf');
    assert.equal(response.status, 415);
  });

  await t.test('rejects invalid PDF file content', async () => {
    const response = await uploadPdf(
      Buffer.from('This is not a PDF'),
      'application/pdf',
      'invalid.pdf'
    );

    assert.equal(response.status, 415);
  });

  await t.test('rejects PDFs larger than 10 MB', async () => {
    const oversizedPdf = Buffer.alloc(10 * 1024 * 1024 + 1, 0x41);
    oversizedPdf.write('%PDF-', 0, 'ascii');

    const response = await uploadPdf(oversizedPdf);

    assert.equal(response.status, 413);
  });

  await t.test('rejects unauthenticated PDF uploads', async () => {
    authorized = false;

    const response = await uploadPdf(validPdf);

    assert.equal(response.status, 401);

    authorized = true;
  });

  await t.test('deletes an uploaded itinerary PDF', async () => {
    const uploadResponse = await uploadPdf(validPdf);
    assert.equal(uploadResponse.status, 200);

    const uploaded = await uploadResponse.json();

    const savedPath = path.join(
      uploadDir,
      'trip-itineraries',
      path.basename(uploaded.url)
    );

    assert.equal(fs.existsSync(savedPath), true);

    const deleteResponse = await fetch(
      `${baseUrl}/api/upload/itinerary-pdf`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: uploaded.url })
      }
    );

    assert.equal(deleteResponse.status, 200);
    assert.equal(fs.existsSync(savedPath), false);
  });

  await t.test('rejects deletion of an unrelated upload URL', async () => {
    const response = await fetch(
      `${baseUrl}/api/upload/itinerary-pdf`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: '/uploads/some-other-file.pdf'
        })
      }
    );

    assert.equal(response.status, 400);
  });

  await t.test('rejects unauthenticated PDF deletion', async () => {
    authorized = false;

    const response = await fetch(
      `${baseUrl}/api/upload/itinerary-pdf`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: '/uploads/trip-itineraries/example.pdf'
        })
      }
    );

    assert.equal(response.status, 401);
  });
});