import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getLocalFilePath, verifyLocalToken, LOCAL_STORAGE_DIR, MAX_FILE_SIZE_BYTES, MAX_UPLOAD_MB } from '../services/r2.js';

const STREAM_CHUNK_BYTES = 64 * 1024; // 64 KB chunks keep RAM nearly flat across concurrent 50 MB uploads
const MAX_SINGLE_PART_BYTES = 10 * 1024 * 1024; // 10 MB cap per parallel chunk

async function streamToFileWithGuard(
  body: any,
  destPath: string,
  maxBytes: number,
  limitLabel: string
): Promise<number> {
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  let bytesWritten = 0;
  try {
    if (body && typeof body.pipe === 'function') {
      const byteGuard = new Transform({
        transform(chunk, _encoding, callback) {
          bytesWritten += chunk.length;
          if (bytesWritten > maxBytes) {
            const err: any = new Error(limitLabel);
            err.statusCode = 413;
            callback(err);
            return;
          }
          callback(null, chunk);
        }
      });

      await pipeline(body, byteGuard, fs.createWriteStream(tmpPath, { highWaterMark: STREAM_CHUNK_BYTES }));
      await fs.promises.rename(tmpPath, destPath);
    } else {
      const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
      if (buffer.length > maxBytes) {
        const err: any = new Error(limitLabel);
        err.statusCode = 413;
        throw err;
      }
      bytesWritten = buffer.length;
      await fs.promises.writeFile(destPath, buffer);
    }
    return bytesWritten;
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readSmallJsonBody(body: any): Promise<any> {
  if (!body) return {};
  if (typeof body === 'object' && !Buffer.isBuffer(body) && typeof body.pipe !== 'function') {
    return body;
  }
  if (Buffer.isBuffer(body) || typeof body === 'string') {
    const text = body.toString('utf8').trim();
    return text ? JSON.parse(text) : {};
  }
  if (typeof body.pipe === 'function') {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of body) {
      total += chunk.length;
      if (total > 16 * 1024) throw new Error('JSON payload too large');
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    return text ? JSON.parse(text) : {};
  }
  return {};
}

export const localStorageRoutes: FastifyPluginAsync = async (fastify) => {
  // Pass raw readable stream directly without buffering the entire file in RAM
  fastify.addContentTypeParser('*', (_req, payload, done) => {
    done(null, payload);
  });

  // Local storage PUT upload endpoint (streams raw file chunks straight to disk)
  fastify.put('/storage/upload', async (request: FastifyRequest, reply: FastifyReply) => {
    const key = (request.query as any).key as string;
    const token = (request.query as any).token as string;

    if (!key) {
      return reply.code(400).send({ error: 'Missing key parameter' });
    }

    if (token && !verifyLocalToken(key, token)) {
      return reply.code(403).send({ error: 'Invalid or expired upload token' });
    }

    const contentLength = Number(request.headers['content-length'] || 0);
    if (contentLength > MAX_FILE_SIZE_BYTES) {
      if (typeof (request.body as any)?.destroy === 'function') {
        (request.body as any).destroy();
      }
      return reply.code(413).send({ error: `File size exceeds ${MAX_UPLOAD_MB}MB limit` });
    }

    const targetPath = getLocalFilePath(key);

    try {
      const size = await streamToFileWithGuard(
        request.body,
        targetPath,
        MAX_FILE_SIZE_BYTES,
        `File size exceeds ${MAX_UPLOAD_MB}MB limit`
      );

      return reply.code(200).send({
        success: true,
        key,
        size,
        message: 'File stored successfully via streaming disk write'
      });
    } catch (err: any) {
      const code = err?.statusCode === 413 ? 413 : 500;
      return reply.code(code).send({ error: code === 413 ? err.message : `Upload write failed: ${err.message}` });
    }
  });

  // Parallel Chunk Upload (streams individual 2-4 MB chunks directly to disk at full speed)
  fastify.put('/storage/upload-chunk', async (request: FastifyRequest, reply: FastifyReply) => {
    const q = (request.query as any) || {};
    const key = String(q.key || '');
    const token = String(q.token || '');
    const uploadId = String(q.uploadId || '');
    const index = Number(q.index);

    if (!key || !/^[a-zA-Z0-9_-]{4,64}$/.test(uploadId) || !Number.isInteger(index) || index < 0 || index > 100) {
      return reply.code(400).send({ error: 'Invalid chunk upload parameters' });
    }
    if (token && !verifyLocalToken(key, token)) {
      return reply.code(403).send({ error: 'Invalid or expired upload token' });
    }

    const chunkPath = path.join(LOCAL_STORAGE_DIR, '_chunks', uploadId, `${index}.part`);
    try {
      const size = await streamToFileWithGuard(
        request.body,
        chunkPath,
        MAX_SINGLE_PART_BYTES,
        'Chunk exceeds 10MB limit'
      );
      return reply.code(200).send({ success: true, index, size });
    } catch (err: any) {
      const code = err?.statusCode === 413 ? 413 : 500;
      return reply.code(code).send({ error: err?.message || 'Chunk upload failed' });
    }
  });

  // Assemble uploaded chunks sequentially into final file via 64 KB streams (zero full-file RAM buffer)
  fastify.post('/storage/complete-chunks', async (request: FastifyRequest, reply: FastifyReply) => {
    let payload: any = {};
    try {
      payload = await readSmallJsonBody(request.body);
    } catch {
      return reply.code(400).send({ error: 'Invalid JSON body' });
    }

    const key = String(payload.key || '');
    const token = String(payload.token || '');
    const uploadId = String(payload.uploadId || '');
    const totalChunks = Number(payload.totalChunks);

    if (!key || !/^[a-zA-Z0-9_-]{4,64}$/.test(uploadId) || !Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 100) {
      return reply.code(400).send({ error: 'Invalid chunk assembly parameters' });
    }
    if (token && !verifyLocalToken(key, token)) {
      return reply.code(403).send({ error: 'Invalid or expired upload token' });
    }

    const chunkDir = path.join(LOCAL_STORAGE_DIR, '_chunks', uploadId);
    const targetPath = getLocalFilePath(key);
    const tmpFinal = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });

    let totalBytes = 0;
    try {
      const out = fs.createWriteStream(tmpFinal, { highWaterMark: STREAM_CHUNK_BYTES });
      for (let i = 0; i < totalChunks; i++) {
        const partPath = path.join(chunkDir, `${i}.part`);
        if (!fs.existsSync(partPath)) {
          out.destroy();
          throw Object.assign(new Error(`Missing chunk ${i}`), { statusCode: 400 });
        }
        const stat = await fs.promises.stat(partPath);
        totalBytes += stat.size;
        if (totalBytes > MAX_FILE_SIZE_BYTES) {
          out.destroy();
          throw Object.assign(new Error(`File size exceeds ${MAX_UPLOAD_MB}MB limit`), { statusCode: 413 });
        }

        await new Promise<void>((resolve, reject) => {
          const rs = fs.createReadStream(partPath, { highWaterMark: STREAM_CHUNK_BYTES });
          rs.on('error', reject);
          out.once('error', reject);
          rs.on('end', () => {
            out.removeListener('error', reject);
            resolve();
          });
          rs.pipe(out, { end: false });
        });
      }

      await new Promise<void>((resolve, reject) => {
        out.once('error', reject);
        out.once('finish', () => resolve());
        out.end();
      });

      await fs.promises.rename(tmpFinal, targetPath);
      await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => {});

      return reply.code(200).send({ success: true, key, size: totalBytes });
    } catch (err: any) {
      await fs.promises.unlink(tmpFinal).catch(() => {});
      const code = err?.statusCode === 413 ? 413 : (err?.statusCode === 400 ? 400 : 500);
      return reply.code(code).send({ error: err?.message || 'Chunk assembly failed' });
    }
  });

  // Local storage GET download endpoint (serves file stream to Windows Agent or browser)
  fastify.get('/storage/download/*', async (request, reply) => {
    const key = (request.params as any)['*'] as string;
    if (!key) {
      return reply.code(400).send({ error: 'Missing file key' });
    }

    const targetPath = getLocalFilePath(key);
    if (!fs.existsSync(targetPath)) {
      return reply.code(404).send({ error: 'File not found in local storage' });
    }

    const stat = await fs.promises.stat(targetPath);
    const ext = path.extname(targetPath).toLowerCase();
    let mimeType = 'application/octet-stream';
    if (ext === '.pdf') mimeType = 'application/pdf';
    else if (ext === '.jpg' || ext === '.jpeg' || ext === '.jfif') mimeType = 'image/jpeg';
    else if (ext === '.png') mimeType = 'image/png';
    else if (ext === '.webp') mimeType = 'image/webp';
    else if (ext === '.bmp') mimeType = 'image/bmp';
    else if (ext === '.tiff' || ext === '.tif') mimeType = 'image/tiff';
    else if (ext === '.heic' || ext === '.heif') mimeType = 'image/heic';

    reply.header('Content-Type', mimeType);
    reply.header('Content-Length', stat.size);
    reply.header('Content-Disposition', `inline; filename="${path.basename(targetPath)}"`);

    return reply.send(fs.createReadStream(targetPath, { highWaterMark: STREAM_CHUNK_BYTES }));
  });
};
