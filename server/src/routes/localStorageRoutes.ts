import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getLocalFilePath, verifyLocalToken, MAX_FILE_SIZE_BYTES, MAX_UPLOAD_MB } from '../services/r2.js';

const STREAM_CHUNK_BYTES = 64 * 1024; // 64 KB chunks keep RAM nearly flat across concurrent 50 MB uploads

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
    const targetDir = path.dirname(targetPath);
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;

    await fs.promises.mkdir(targetDir, { recursive: true });

    let bytesWritten = 0;
    try {
      const body = request.body as any;

      if (body && typeof body.pipe === 'function') {
        const byteGuard = new Transform({
          transform(chunk, _encoding, callback) {
            bytesWritten += chunk.length;
            if (bytesWritten > MAX_FILE_SIZE_BYTES) {
              const err: any = new Error(`File size exceeds ${MAX_UPLOAD_MB}MB limit`);
              err.statusCode = 413;
              callback(err);
              return;
            }
            callback(null, chunk);
          }
        });

        await pipeline(body, byteGuard, fs.createWriteStream(tmpPath, { highWaterMark: STREAM_CHUNK_BYTES }));
        await fs.promises.rename(tmpPath, targetPath);
      } else {
        const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
        if (buffer.length > MAX_FILE_SIZE_BYTES) {
          return reply.code(413).send({ error: `File size exceeds ${MAX_UPLOAD_MB}MB limit` });
        }
        bytesWritten = buffer.length;
        await fs.promises.writeFile(targetPath, buffer);
      }

      return reply.code(200).send({
        success: true,
        key,
        size: bytesWritten,
        message: 'File stored successfully via streaming disk write'
      });
    } catch (err: any) {
      try {
        if (fs.existsSync(tmpPath)) await fs.promises.unlink(tmpPath);
      } catch (_) {}
      const code = err?.statusCode === 413 ? 413 : 500;
      return reply.code(code).send({ error: code === 413 ? err.message : `Upload write failed: ${err.message}` });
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
