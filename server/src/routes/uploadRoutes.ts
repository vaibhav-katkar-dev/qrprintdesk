import { FastifyPluginAsync } from 'fastify';
import { Db } from 'mongodb';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PDFDocument } from 'pdf-lib';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  generateFileKey,
  getPresignedUploadUrl,
  headR2Object,
  isLocalStorage,
  getLocalFilePath,
  s3Client,
  MAX_FILE_SIZE_BYTES,
  MAX_UPLOAD_MB,
  HYBRID_LOCAL_THRESHOLD_BYTES
} from '../services/r2.js';
import { ShopDocument } from '../types.js';

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/bmp',
  'image/jfif',
  'image/tiff',
  'image/heic',
  'image/heif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
]);

const PDF_SCAN_WINDOW_BYTES = 64 * 1024;
const PDF_LIB_MAX_BYTES = 10 * 1024 * 1024; // Avoid 150+ MB pdf-lib heap spikes on large PDFs

async function countPdfPagesLowMem(filePath: string, fileSize: number): Promise<number> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const headLen = Math.min(fileSize, PDF_SCAN_WINDOW_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    await handle.read(headBuf, 0, headLen, 0);

    let maxCount = 0;
    const scanText = (buf: Buffer) => {
      const str = buf.toString('latin1');
      for (const m of str.matchAll(/\/Type\s*\/Pages[\s\S]*?\/Count\s+(\d+)/g)) {
        const n = parseInt(m[1], 10);
        if (n > maxCount) maxCount = n;
      }
    };
    scanText(headBuf);

    if (maxCount === 0 && fileSize > headLen) {
      const tailLen = Math.min(fileSize, PDF_SCAN_WINDOW_BYTES);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      await handle.read(tailBuf, 0, tailLen, Math.max(0, fileSize - tailLen));
      scanText(tailBuf);
    }
    if (maxCount > 0) return maxCount;

    if (fileSize <= PDF_LIB_MAX_BYTES) {
      const fullBuf = await fs.promises.readFile(filePath);
      const pdfDoc = await PDFDocument.load(fullBuf, { ignoreEncryption: true });
      return Math.max(1, pdfDoc.getPageCount());
    }
  } catch (_) {}
  finally {
    if (handle) await handle.close().catch(() => {});
  }
  return 1;
}

function getRequestOrigin(request: any): string | undefined {
  const fwdHost = request.headers?.['x-forwarded-host'];
  const host = fwdHost || request.headers?.host;
  if (!host || String(host).startsWith('localhost:80')) return undefined;
  const proto = request.headers?.['x-forwarded-proto'] || request.protocol || 'http';
  return `${proto}://${host}`;
}

export const uploadRoutes: FastifyPluginAsync<{ db: Db }> = async (fastify, opts) => {
  const db = opts.db;

  // Direct file upload endpoint (Multipart form-data, streamed to disk with zero full-file RAM buffer)
  fastify.post('/uploads/direct', async (request, reply) => {
    let filePart: any;
    try {
      filePart = await request.file();
    } catch (err: any) {
      return reply.code(400).send({ error: 'File upload error: ' + err.message });
    }

    if (!filePart) {
      return reply.code(400).send({ error: 'No file received in upload' });
    }

    const rawSlug = (filePart.fields?.shopSlug as any)?.value || (request.query as any)?.shopSlug || 'default';
    const shopSlug = String(rawSlug).replace(/^\/+|\/+$/g, '').split('?')[0].trim().toLowerCase() || 'default';
    const shop = await db.collection<ShopDocument>('shops').findOne({ slug: shopSlug, isActive: true });
    if (!shop) {
      filePart.file.resume();
      return reply.code(404).send({ error: `Shop "${shopSlug}" not found or inactive` });
    }

    const filename = filePart.filename || 'document.pdf';
    let mimeType = filePart.mimetype || 'application/pdf';

    // Detect MIME from extension if generic octet-stream
    const ext = (filename.split('.').pop() || 'pdf').toLowerCase();
    if (ext === 'pdf') mimeType = 'application/pdf';
    else if (ext === 'jpg' || ext === 'jpeg' || ext === 'jfif') mimeType = 'image/jpeg';
    else if (ext === 'png') mimeType = 'image/png';
    else if (ext === 'webp') mimeType = 'image/webp';
    else if (ext === 'bmp') mimeType = 'image/bmp';
    else if (ext === 'tiff' || ext === 'tif') mimeType = 'image/tiff';
    else if (ext === 'heic' || ext === 'heif') mimeType = 'image/heic';

    if (!ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())) {
      filePart.file.resume();
      return reply.code(400).send({ error: `Unsupported file type: ${mimeType}` });
    }

    const fileKey = generateFileKey(shop._id.toString(), ext);
    const localPath = getLocalFilePath(fileKey);
    const tmpPath = `${localPath}.tmp.${process.pid}.${Date.now()}`;
    await fs.promises.mkdir(path.dirname(localPath), { recursive: true });

    let fileSize = 0;
    try {
      const byteGuard = new Transform({
        transform(chunk, _enc, cb) {
          fileSize += chunk.length;
          if (fileSize > MAX_FILE_SIZE_BYTES) {
            const err: any = new Error(`File size exceeds ${MAX_UPLOAD_MB}MB limit`);
            err.statusCode = 400;
            cb(err);
            return;
          }
          cb(null, chunk);
        }
      });

      await pipeline(filePart.file, byteGuard, fs.createWriteStream(tmpPath, { highWaterMark: 64 * 1024 }));
      if (filePart.file.truncated || fileSize <= 0 || fileSize > MAX_FILE_SIZE_BYTES) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        return reply.code(400).send({ error: `File size exceeds ${MAX_UPLOAD_MB}MB limit or is empty` });
      }
      await fs.promises.rename(tmpPath, localPath);
    } catch (err: any) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      return reply.code(400).send({ error: err?.message || 'Streaming upload failed' });
    }

    let pageCount = 1;
    if (mimeType.toLowerCase() === 'application/pdf' || ext === 'pdf') {
      pageCount = await countPdfPagesLowMem(localPath, fileSize);
    }

    // Hybrid cloud sync: push only <= threshold files to B2/R2 via ReadStream; keep > threshold on local VPS
    if (!isLocalStorage && s3Client && fileSize <= HYBRID_LOCAL_THRESHOLD_BYTES) {
      const bucket = process.env.R2_BUCKET_NAME || process.env.S3_BUCKET_NAME || 'printtestxyz';
      s3Client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: fileKey,
        Body: fs.createReadStream(localPath, { highWaterMark: 64 * 1024 }),
        ContentLength: fileSize,
        ContentType: mimeType
      })).then(() => {
        // Free VPS SSD space once safely replicated to cloud bucket
        fs.promises.unlink(localPath).catch(() => {});
      }).catch((err: any) => {
        fastify.log.warn({ err: err.message, fileKey }, 'Background cloud storage sync notice');
      });
    }

    return reply.code(201).send({
      success: true,
      fileKey,
      originalFilename: filename,
      fileSize,
      mimeType,
      pageCount
    });
  });

  // Request upload URL: routes <=5MB to Cloud (B2/R2) & >5MB directly to VPS streaming endpoint, plus always returns fallbackUrl
  fastify.post<{
    Body: {
      shopSlug: string;
      filename: string;
      mimeType: string;
      fileSize: number;
    };
  }>('/uploads/presigned-url', async (request, reply) => {
    const { shopSlug, filename, mimeType, fileSize } = request.body || {};

    if (!shopSlug || !filename || !mimeType || typeof fileSize !== 'number') {
      return reply.code(400).send({ error: 'Missing required upload parameters' });
    }

    if (!ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())) {
      return reply.code(400).send({ error: `Unsupported MIME type: ${mimeType}` });
    }

    if (fileSize <= 0 || fileSize > MAX_FILE_SIZE_BYTES) {
      return reply.code(400).send({ error: `File size exceeds ${MAX_UPLOAD_MB}MB limit or is invalid` });
    }

    const shop = await db.collection<ShopDocument>('shops').findOne({ slug: shopSlug, isActive: true });
    if (!shop) {
      return reply.code(404).send({ error: 'Shop not found' });
    }

    const ext = filename.split('.').pop() || 'pdf';
    const key = generateFileKey(shop._id.toString(), ext);
    const reqOrigin = getRequestOrigin(request);

    const { url, storageTarget, fallbackUrl } = await getPresignedUploadUrl(key, mimeType, 300, fileSize, reqOrigin);

    return reply.send({
      key,
      fileKey: key,
      uploadUrl: url,
      fallbackUploadUrl: fallbackUrl,
      storageTarget,
      expiresIn: 300
    });
  });

  // Verify that an uploaded file exists
  fastify.post<{
    Body: {
      fileKey: string;
    };
  }>('/uploads/verify', async (request, reply) => {
    const { fileKey } = request.body || {};
    if (!fileKey) {
      return reply.code(400).send({ error: 'Missing fileKey' });
    }

    const check = await headR2Object(fileKey);
    return reply.send(check);
  });
};
