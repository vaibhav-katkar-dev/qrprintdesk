import fastify, { FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { Db, MongoClient } from 'mongodb';
import { authRoutes } from './routes/authRoutes.js';
import { uploadRoutes } from './routes/uploadRoutes.js';
import { orderRoutes } from './routes/orderRoutes.js';
import { agentRoutes } from './routes/agentRoutes.js';
import { adminRoutes } from './routes/adminRoutes.js';
import { webhookRoutes } from './routes/webhookRoutes.js';
import { dashboardRoutes } from './routes/dashboardRoutes.js';
import { localStorageRoutes } from './routes/localStorageRoutes.js';
import { vendorRoutes } from './routes/vendorRoutes.js';
import { whatsappRoutes } from './routes/whatsappRoutes.js';
import { WebSocketHub } from './services/wsHub.js';
import { OutboxWorker } from './services/outboxWorker.js';
import { R2CleanupWorker } from './services/r2CleanupWorker.js';
import { MAX_FILE_SIZE_BYTES } from './services/r2.js';

export interface AppInstance {
  fastify: FastifyInstance;
  wsHub: WebSocketHub;
  outboxWorker: OutboxWorker;
  cleanupWorker: R2CleanupWorker;
  close: () => Promise<void>;
}

export function buildApp(db: Db, mongoClient: MongoClient, startWorkers: boolean = false): AppInstance {
  const app = fastify({
    // Default 50 MB limit (configurable via MAX_UPLOAD_MB) with streaming write paths
    bodyLimit: MAX_FILE_SIZE_BYTES,
    logger: {
      level: process.env.LOG_LEVEL || 'error',
      serializers: {
        req(req) {
          return {
            method: req.method,
            url: req.url,
            remoteAddress: req.ip
          };
        }
      }
    }
  });

  // Preserve raw body for webhook signature verification while parsing JSON
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    try {
      let raw = body.toString('utf8');
      if (raw.charCodeAt(0) === 0xFEFF) {
        raw = raw.slice(1);
      }
      (req as any).rawBody = raw;
      if (!raw || raw.trim() === '') {
        return done(null, {});
      }
      const parsed = JSON.parse(raw);
      done(null, parsed);
    } catch (err: any) {
      done(err, undefined);
    }
  });

  // Support application/x-www-form-urlencoded for PayU webhook and return postbacks
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (req, body, done) => {
    try {
      const rawStr = typeof body === 'string' ? body : body.toString('utf8');
      (req as any).rawBody = rawStr;
      const params = new URLSearchParams(rawStr);
      const parsed: Record<string, string> = {};
      for (const [key, val] of params.entries()) {
        parsed[key] = val;
      }
      done(null, parsed);
    } catch (err: any) {
      done(err, undefined);
    }
  });

  // Block public installer/executable downloads; vendor app is distributed privately only.
  app.addHook('onRequest', async (request, reply) => {
    let pathname = (request.raw.url || request.url || '').split('?')[0];
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // keep raw pathname if decoding fails
    }
    const lowerPath = pathname.replace(/\/+$/, '').toLowerCase();
    if (lowerPath.endsWith('.exe')) {
      return reply.code(404).send({ error: 'Not found' });
    }
  });

  // Keep JSON/form bodies small; large file uploads use multipart/raw streaming parsers.
  const jsonBodyLimitBytes = Math.max(1024, Number(process.env.JSON_BODY_LIMIT_BYTES || 5 * 1024 * 1024));
  app.addHook('onRequest', async (request, reply) => {
    const contentType = String(request.headers['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json') && !contentType.includes('application/x-www-form-urlencoded')) return;
    const contentLength = Number(request.headers['content-length'] || 0);
    if (contentLength > jsonBodyLimitBytes) {
      return reply.code(413).send({ error: 'Request body too large' });
    }
  });

  // Register Multipart plugin for direct file uploads (uses MAX_FILE_SIZE_BYTES, streamed to disk)
  app.register(fastifyMultipart, {
    limits: {
      fileSize: MAX_FILE_SIZE_BYTES,
      files: 10
    }
  });

  // Register Static plugin for customer PWA files
  const candidateDirs = [
    path.join(process.cwd(), 'server', 'public'),
    path.join(process.cwd(), 'public'),
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../public')
  ];
  let resolvedPublicDir = candidateDirs[0];
  for (const d of candidateDirs) {
    if (fs.existsSync(d)) {
      resolvedPublicDir = d;
      break;
    }
  }

  app.register(fastifyStatic, {
    root: resolvedPublicDir,
    prefix: '/public/',
    maxAge: 86400000, // 24hr cache for bandwidth & speed optimization
    etag: true
  });

  // Customer Android app APK (public download; vendor installer remains private)
  const customerApkCandidates = [
    path.join(process.cwd(), 'android', 'QrPrintDesk_Customer.apk'),
    path.join(process.cwd(), '..', 'android', 'QrPrintDesk_Customer.apk'),
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../android', 'QrPrintDesk_Customer.apk')
  ];
  const customerApkPath = customerApkCandidates.find((candidate) => fs.existsSync(candidate));
  app.get('/downloads/QrPrintDesk_Customer.apk', async (_request, reply) => {
    if (!customerApkPath) {
      return reply.code(404).send({ error: 'Customer app APK not found' });
    }
    reply.header('Content-Type', 'application/vnd.android.package-archive');
    reply.header('Content-Disposition', 'attachment; filename="QrPrintDesk_Customer.apk"');
    reply.header('Cache-Control', 'public, max-age=3600');
    return reply.send(fs.createReadStream(customerApkPath));
  });

  // Support /assets/* directly as well as /public/assets/*
  app.get('/assets/*', async (req, reply) => {
    const assetPath = req.url.replace(/^\/assets\//, '').split('?')[0];
    const fullPath = path.join(resolvedPublicDir, 'assets', assetPath);
    if (fs.existsSync(fullPath)) {
      const ext = path.extname(assetPath).toLowerCase();
      const mimeTypes: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.ico': 'image/x-icon',
        '.svg': 'image/svg+xml',
        '.webp': 'image/webp'
      };
      if (mimeTypes[ext]) reply.type(mimeTypes[ext]);
      return reply.sendFile(path.join('assets', assetPath), resolvedPublicDir);
    }
    return reply.code(404).send({ error: 'Asset not found' });
  });

  // Indexes are managed centrally in db/mongo.ts ensureIndexes() — no duplicates here

  // Register WebSocket plugin
  app.register(fastifyWebsocket);

  // Initialize WS Hub and Workers
  const wsHub = new WebSocketHub(db);
  const outboxWorker = new OutboxWorker(db, wsHub);
  const cleanupWorker = new R2CleanupWorker(db);

  // Health check endpoint
  app.get('/health', async () => {
    let mongoOk = false;
    try {
      await db.command({ ping: 1 });
      mongoOk = true;
    } catch (_) {}

    return {
      status: mongoOk ? 'healthy' : 'unhealthy',
      time: new Date().toISOString(),
      mongo: mongoOk ? 'connected' : 'disconnected'
    };
  });

  // Secured Admin Dashboard Route
  app.get('/admin', async (req, reply) => {
    return reply.sendFile('admin.html', resolvedPublicDir);
  });

  // Self-Service Vendor Portal & Web Login Routes
  const serveVendorPortal = async (req: any, reply: any) => {
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    return reply.sendFile('vendor-portal.html', resolvedPublicDir);
  };
  app.get('/vendor', serveVendorPortal);
  app.get('/vendor-portal.html', serveVendorPortal);
  app.get('/login', serveVendorPortal);
  app.get('/portal', serveVendorPortal);

  // Marketing and legal static pages
  const publicStaticFiles: Record<string, string> = {
    '/about': 'about.html',
    '/about.html': 'about.html',
    '/contact': 'contact.html',
    '/contact.html': 'contact.html',
    '/privacy': 'privacy.html',
    '/privacy.html': 'privacy.html',
    '/terms': 'terms.html',
    '/terms.html': 'terms.html',
    '/refund-policy.html': 'refund-policy.html',
    '/refund': 'refund-policy.html',
    '/shipping-policy.html': 'shipping-policy.html',
    '/shipping': 'shipping-policy.html',
    '/style.css': 'style.css'
  };
  for (const [routePath, filename] of Object.entries(publicStaticFiles)) {
    app.get(routePath, async (req, reply) => {
      const fullPath = path.join(resolvedPublicDir, filename);
      if (fs.existsSync(fullPath)) {
        return reply.sendFile(filename, resolvedPublicDir);
      }
      return reply.code(404).send({ error: 'File not found' });
    });
  }

  // Customer PWA Routes (HTML never cached so customers always run latest frontend code)
  app.get('/shop/:shopSlug', async (req, reply) => {
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    return reply.sendFile('index.html', resolvedPublicDir);
  });

  app.get('/print', async (req, reply) => {
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    return reply.sendFile('index.html', resolvedPublicDir);
  });

  // Favicon Route
  app.get('/favicon.ico', async (req, reply) => {
    const icoPath = path.join(resolvedPublicDir, 'favicon.ico');
    if (fs.existsSync(icoPath)) {
      return reply.type('image/x-icon').sendFile('favicon.ico', resolvedPublicDir);
    }
    return reply.code(204).send();
  });

  // Website Landing Page Route
  app.get('/', async (req, reply) => {
    return reply.sendFile('landing.html', resolvedPublicDir);
  });

  // Register WS handler
  app.register(async (instance) => {
    wsHub.register(instance);
  });

  // Register API route plugins
  app.register(authRoutes, { prefix: '/api', db });
  app.register(uploadRoutes, { prefix: '/api', db });
  app.register(orderRoutes, { prefix: '/api', db, wsHub });
  app.register(agentRoutes, { prefix: '/api', db, wsHub });
  app.register(adminRoutes, { prefix: '/api', db });
  app.register(webhookRoutes, { prefix: '/api', db, mongoClient, wsHub });
  app.register(dashboardRoutes, { db, wsHub });
  app.register(localStorageRoutes, { prefix: '/api' });
  app.register(vendorRoutes, { prefix: '/api', db, wsHub });
  app.register(whatsappRoutes, { prefix: '/api', db, wsHub });

  if (startWorkers) {
    outboxWorker.start();
    cleanupWorker.start();
  }

  const close = async () => {
    outboxWorker.stop();
    cleanupWorker.stop();
    wsHub.close();
    await app.close();
  };

  return {
    fastify: app,
    wsHub,
    outboxWorker,
    cleanupWorker,
    close
  };
}
