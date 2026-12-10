import { FastifyPluginAsync } from 'fastify';
import { Db, ObjectId } from 'mongodb';
import crypto from 'node:crypto';
import fs from 'node:fs';
import QRCode from 'qrcode';
import { headR2Object, getLocalFilePath, MAX_UPLOAD_MB } from '../services/r2.js';
import { countPdfPagesFromFile } from '../services/pdfPageCounter.js';
import { calculateGrossPrintPaise, calculateOrderPrice, normalizePagesPerSheet } from '../services/pricing.js';
import { createCashfreeOrderSession, fetchCashfreeOrderStatus } from '../services/cashfree.js';
import { createPayUCheckoutParams } from '../services/payu.js';
import { getShopSubscription, incrementShopOrderCount } from '../services/subscription.js';
import { fulfillPaidOrder } from '../services/paymentFulfillment.js';
import { WebSocketHub } from '../services/wsHub.js';
import { OrderDocument, ShopDocument, IdempotencyKeyDocument, JobDocument, OutboxDocument } from '../types.js';
import { outboxBus } from '../services/outboxWorker.js';

export const orderRoutes: FastifyPluginAsync<{ db: Db; wsHub?: WebSocketHub }> = async (fastify, opts) => {
  const db = opts.db;
  const wsHub = opts.wsHub;

  // Get Shop Info for Customer PWA
  fastify.get<{ Params: { shopSlug: string } }>('/shops/:shopSlug/info', async (request, reply) => {
    const { shopSlug } = request.params;
    const shop = await db.collection<ShopDocument>('shops').findOne({ slug: shopSlug, isActive: true });
    if (!shop) {
      return reply.code(404).send({ error: 'Shop not found' });
    }

    const isConnected = wsHub ? wsHub.isAgentConnected(shop._id.toString()) : false;

    return reply.send({
      name: shop.name,
      slug: shop.slug,
      contactPhone: shop.contactPhone || undefined,
      storePhotoDataUrl: shop.storePhotoDataUrl || undefined,
      location: shop.location || undefined,
      pricing: {
        bwRate: (shop.pricing.bwPerPagePaise ?? 200) / 100,
        colorRate: (shop.pricing.colorPerPagePaise ?? 1000) / 100,
        duplexDiscount: (shop.pricing.duplexDiscountPaise ?? 50) / 100,
        bwPerPagePaise: shop.pricing.bwPerPagePaise ?? 200,
        colorPerPagePaise: shop.pricing.colorPerPagePaise ?? 1000,
        duplexDiscountPaise: shop.pricing.duplexDiscountPaise ?? 50
      },
      printOptions: shop.printOptions || {
        allowColor: true,
        allowBW: true,
        allowSimplex: true,
        allowDuplexLong: true,
        allowDuplexShort: false,
        allow2on1: true,
        allowPortrait: true,
        allowLandscape: true,
        defaultColorMode: 'monochrome',
        defaultOrientation: 'portrait',
        defaultDuplex: 'simplex',
        defaultPagesPerSheet: 1,
        maxCopies: 10
      },
      requireCustomerName: shop.requireCustomerName ?? false,
      payAtCounter: shop.payAtCounter ?? true,
      enableOnlinePayment: shop.enableOnlinePayment ?? false,
      agentOnline: isConnected,
      maxUploadMb: MAX_UPLOAD_MB,
      sandbox: process.env.CASHFREE_ENV === 'SANDBOX'
    });
  });

  // Get Shop QR Code Data URL for Mobile Scanning
  fastify.get<{ Params: { shopSlug: string } }>('/shops/:shopSlug/qr', async (request, reply) => {
    const { shopSlug } = request.params;
    const shop = await db.collection<ShopDocument>('shops').findOne({ slug: shopSlug, isActive: true });
    if (!shop) {
      return reply.code(404).send({ error: 'Shop not found' });
    }

    // Prioritize configured canonical public URL (e.g. Cloudflare tunnel / custom domain)
    const baseUrl = (process.env.SERVER_BASE_URL || process.env.SERVER_URL || '').replace(/\/+$/, '');
    let shopUrl: string;
    if (baseUrl) {
      shopUrl = `${baseUrl}/shop/${shop.slug}`;
    } else {
      const host = request.headers.host || `localhost:${process.env.PORT || 3000}`;
      const protocol = request.headers['x-forwarded-proto'] || 'http';
      shopUrl = `${protocol}://${host}/shop/${shop.slug}`;
    }

    try {
      const qrDataUrl = await QRCode.toDataURL(shopUrl, {
        margin: 2,
        width: 320,
        color: {
          dark: '#0f172a',
          light: '#ffffff'
        }
      });
      return reply.send({ shopUrl, qrDataUrl });
    } catch (err: any) {
      return reply.code(500).send({ error: 'Failed to generate QR code: ' + err.message });
    }
  });

  // Customer Android app QR for vendor desktop / counter posters
  fastify.get('/customer-app/qr', async (request, reply) => {
    const baseUrl = (process.env.SERVER_BASE_URL || process.env.SERVER_URL || '').replace(/\/+$/, '');
    let apkUrl: string;
    if (baseUrl) {
      apkUrl = `${baseUrl}/downloads/QrPrintDesk_Customer.apk`;
    } else {
      const host = request.headers.host || `localhost:${process.env.PORT || 3000}`;
      const protocol = request.headers['x-forwarded-proto'] || 'http';
      apkUrl = `${protocol}://${host}/downloads/QrPrintDesk_Customer.apk`;
    }

    try {
      const qrDataUrl = await QRCode.toDataURL(apkUrl, {
        margin: 2,
        width: 320,
        color: {
          dark: '#0f172a',
          light: '#ffffff'
        }
      });
      return reply.send({ apkUrl, qrDataUrl, fileName: 'QrPrintDesk_Customer.apk' });
    } catch (err: any) {
      return reply.code(500).send({ error: 'Failed to generate customer app QR code: ' + err.message });
    }
  });

  // Create an order & initiate Cashfree payment session
  fastify.post<{
    Body: {
      idempotencyKey?: string;
      shopSlug: string;
      customerName?: string;
      customerPhone?: string;
      customerNote?: string;
      payAtCounter?: boolean;
      files: Array<{
        fileKey: string;
        originalFilename: string;
        fileSize: number;
        mimeType: string;
        pageCount: number;
        pageRange?: string;
        copies?: number;
        colorMode?: 'monochrome' | 'color';
        pagesPerSheet?: number;
      }>;
      printOptions: {
        copies: number;
        colorMode: 'monochrome' | 'color';
        duplexMode: 'simplex' | 'duplexlong';
        paperSize?: string;
        fitMode?: string;
        orientation?: string;
        pagesPerSheet?: number;
        pageRange?: string;
        stampPaperMode?: boolean;
      };
    };
  }>('/orders', async (request, reply) => {
    try {
    const { idempotencyKey, shopSlug, customerName, customerPhone, customerNote, payAtCounter, files, printOptions } = request.body || {};
    // Debug: log incoming payload shape (remove after diagnosis)
    request.log.info({ shopSlug, fileCount: files?.length, payAtCounter, hasPrintOptions: !!printOptions }, 'POST /api/orders received');
    if (!shopSlug || !files || !Array.isArray(files) || files.length === 0 || !printOptions) {
      return reply.code(400).send({ error: 'Missing required order parameters' });
    }

    // 1. Check idempotency key if provided
    if (idempotencyKey) {
      const existingKey = await db.collection<IdempotencyKeyDocument>('idempotencyKeys').findOne({
        key: idempotencyKey,
        scope: `order_create_${shopSlug}`
      });
      if (existingKey) {
        return reply.send(existingKey.responsePayload);
      }
    }

    // 2. Fetch active shop
    const shop = await db.collection<ShopDocument>('shops').findOne({ slug: shopSlug, isActive: true });
    if (!shop) {
      return reply.code(404).send({ error: 'Shop not found' });
    }

    // Check shop subscription plan limits
    const subInfo = await getShopSubscription(db, shop._id);
    if (!subInfo.canPrint) {
      return reply.code(403).send({
        error: subInfo.accessSuspended
          ? 'This store\'s print service is temporarily suspended. Please contact the shopkeeper.'
          : 'This store has reached its monthly print quota. Please notify the shopkeeper to upgrade their plan.',
        limitReached: !subInfo.accessSuspended,
        accessSuspended: subInfo.accessSuspended
      });
    }

    // 3. Verify each file in storage
    let totalPages = 0;
    for (const file of files) {
      if (!file.fileKey) {
        return reply.code(400).send({ error: 'File entry missing fileKey — one or more documents failed to upload. Please retry.' });
      }
      if (file.pagesPerSheet !== undefined) file.pagesPerSheet = normalizePagesPerSheet(file.pagesPerSheet);
      try {
        const head = await headR2Object(file.fileKey);
        if (!head.exists) {
          return reply.code(400).send({ error: `File not found in storage: ${file.originalFilename || file.fileKey}. Please re-upload and try again.` });
        }
        // Safeguard: if client sent pageCount=1 for a multi-page local PDF without a custom pageRange, recover exact count
        if (!file.pageRange && (file.pageCount || 1) <= 1 && (file.mimeType?.includes('pdf') || /\.pdf$/i.test(file.fileKey))) {
          const localPath = getLocalFilePath(file.fileKey);
          if (fs.existsSync(localPath)) {
            const actualPages = await countPdfPagesFromFile(localPath, head.size);
            if (actualPages > 1) file.pageCount = actualPages;
          }
        }
      } catch (storageErr: any) {
        request.log.error({ err: storageErr, fileKey: file.fileKey }, 'Storage verification error');
        return reply.code(503).send({ error: 'Storage check failed temporarily. Please try again.', retryable: true });
      }
      totalPages += Math.max(1, file.pageCount || 1);
    }

    // 4. Server-side pricing calculation in paise with foolproof defaults
    const bwRate = shop.pricing?.bwPerPagePaise ?? 200;
    const colorRate = shop.pricing?.colorPerPagePaise ?? 1000;
    const duplexDiscount = shop.pricing?.duplexDiscountPaise ?? 50;
    const safePricingConfig = {
      bwPerPagePaise: bwRate,
      colorPerPagePaise: colorRate,
      duplexDiscountPaise: duplexDiscount
    };

    const platformFeePercent = shop.easySplit?.commissionPercent ?? 5;
    const hasPerFileOverrides = files.some(f => f.copies !== undefined || f.colorMode !== undefined || f.pagesPerSheet !== undefined);

    let pricing: ReturnType<typeof calculateOrderPrice>;
    if (hasPerFileOverrides) {
      let grossPaise = 0;
      for (const file of files) {
        grossPaise += calculateGrossPrintPaise({
          pageCount: file.pageCount || 1,
          copies: file.copies || printOptions.copies || 1,
          colorMode: file.colorMode || printOptions.colorMode || 'monochrome',
          duplexMode: printOptions.duplexMode || 'simplex',
          pagesPerSheet: file.pagesPerSheet ?? printOptions.pagesPerSheet
        }, safePricingConfig);
      }
      grossPaise = Math.max(100, grossPaise); // Minimum ₹1.00
      const platformFeePaise = Math.round((grossPaise * platformFeePercent) / 100);
      const vendorSharePaise = grossPaise - platformFeePaise;
      pricing = {
        amountPaise: grossPaise,
        platformFeePaise,
        vendorSharePaise,
        currency: 'INR'
      };
    } else {
      pricing = calculateOrderPrice(
        {
          pageCount: totalPages,
          copies: Math.min(Math.max(1, printOptions.copies || 1), shop.printOptions?.maxCopies ?? 10),
          colorMode: printOptions.colorMode || 'monochrome',
          duplexMode: printOptions.duplexMode || 'simplex',
          pagesPerSheet: printOptions.pagesPerSheet || 1
        },
        safePricingConfig,
        platformFeePercent
      );
      if (pricing.amountPaise < 100) {
        pricing.amountPaise = 100;
        pricing.vendorSharePaise = Math.max(0, 100 - pricing.platformFeePaise);
      }
    }

    const orderId = `ord_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date();
    const retentionHours = Math.max(1, Number(process.env.DEFAULT_RETENTION_HOURS || 24));
    const retentionUntil = new Date(now.getTime() + retentionHours * 60 * 60 * 1000);

    // Prepare Easy Split if vendor is configured
    const orderSplitsInput: Array<{ vendor_id: string; amount?: number; percentage?: number }> = [];
    if (shop.easySplit?.vendorId && shop.easySplit.status === 'ACTIVE') {
      const vendorShareRupees = Number((pricing.vendorSharePaise / 100).toFixed(2));
      orderSplitsInput.push({
        vendor_id: shop.easySplit.vendorId,
        amount: vendorShareRupees
      });
    }

    const isPayAtCounter = (shop.payAtCounter === true) || (payAtCounter === true);

    // 5. Payment Session or Pay at Counter
    const gateway = (process.env.PAYMENT_GATEWAY || 'payu').toLowerCase();
    let paymentSessionId: string | undefined;
    let providerOrderId: string | undefined;
    let payuParams: any = undefined;

    if (!isPayAtCounter) {
      if (gateway === 'payu') {
        try {
          payuParams = createPayUCheckoutParams({
            orderId,
            amountPaise: pricing.amountPaise,
            customerName,
            customerPhone,
            shopSlug
          });
          providerOrderId = orderId;
        } catch (err: any) {
          request.log.error({ err }, 'Failed to create PayU checkout parameters');
          return reply.code(503).send({
            error: 'Payment gateway temporarily unavailable. Please try again in a moment.',
            retryable: true
          });
        }
      } else {
        try {
          const sessionResult = await createCashfreeOrderSession({
            orderId,
            amountPaise: pricing.amountPaise,
            customerName,
            customerPhone,
            orderSplits: orderSplitsInput.length > 0 ? orderSplitsInput : undefined
          });
          paymentSessionId = sessionResult.paymentSessionId;
          providerOrderId = sessionResult.providerOrderId;
        } catch (err: any) {
          request.log.error({ err }, 'Failed to create Cashfree session — returning 503');
          return reply.code(503).send({
            error: 'Payment gateway temporarily unavailable. Please try again in a moment.',
            retryable: true
          });
        }
      }
    }

    // 6. Save order document in MongoDB
    const cleanNote = typeof customerNote === 'string' && customerNote.trim()
      ? customerNote.trim().slice(0, 300)
      : undefined;

    const orderDoc: OrderDocument = {
      _id: new ObjectId(),
      orderId,
      shopId: shop._id,
      customerName,
      customerPhone,
      ...(cleanNote ? { customerNote: cleanNote } : {}),
      files,
      printOptions: {
        copies: Math.min(Math.max(1, printOptions.copies || 1), shop.printOptions?.maxCopies ?? 10),
        colorMode: printOptions.colorMode || 'monochrome',
        duplexMode: printOptions.duplexMode || 'simplex',
        pagesPerSheet: normalizePagesPerSheet(printOptions.pagesPerSheet),
        paperSize: printOptions.paperSize || 'A4',
        fitMode: printOptions.fitMode || 'fit',
        orientation: printOptions.orientation || 'portrait',
        stampPaperMode: Boolean(printOptions.stampPaperMode)
      },
      pricing,
      orderSplits: orderSplitsInput.map((s) => ({
        vendorId: s.vendor_id,
        amount: s.amount,
        percentage: s.percentage,
        status: 'CREATED'
      })),
      status: isPayAtCounter ? 'PAY_AT_COUNTER_PENDING' : 'PAYMENT_PENDING',
      payAtCounter: isPayAtCounter,
      ...(paymentSessionId ? { paymentSessionId } : {}),
      ...(providerOrderId ? { providerOrderId } : {}),
      retentionUntil,
      auditTrail: [
        {
          actor: 'customer',
          from: 'UPLOADED',
          to: isPayAtCounter ? 'PAY_AT_COUNTER_PENDING' : 'PAYMENT_PENDING',
          time: now,
          reason: isPayAtCounter ? 'Order created under Pay at Counter mode' : 'Order created, awaiting payment'
        }
      ],
      createdAt: now,
      updatedAt: now
    };

    await db.collection<OrderDocument>('orders').insertOne(orderDoc);
    await incrementShopOrderCount(db, shop._id);

    let jobId: string | undefined;

    if (isPayAtCounter) {
      jobId = `job_${orderDoc.orderId}`;
      const jobDoc: JobDocument = {
        _id: new ObjectId(),
        jobId,
        orderId: orderDoc.orderId,
        shopId: orderDoc.shopId,
        status: 'QUEUED',
        retryCount: 0,
        auditTrail: [
          {
            actor: 'system',
            from: 'PAY_AT_COUNTER_PENDING',
            to: 'QUEUED',
            time: now,
            reason: 'Pay at counter order created, queued for print confirmation'
          }
        ],
        createdAt: now,
        updatedAt: now
      };
      await db.collection<JobDocument>('jobs').insertOne(jobDoc);

      await db.collection<OutboxDocument>('outbox').insertOne({
        _id: new ObjectId(),
        jobId,
        shopId: orderDoc.shopId,
        payload: {
          type: 'job',
          id: jobId,
          op: 'PRINT_JOB',
          payAtCounter: true
        },
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: now,
        createdAt: now,
        updatedAt: now
      });

      try {
        outboxBus.emit('outbox:new');
      } catch (busErr) {
        request.log.warn({ err: busErr }, 'outboxBus emit warning');
      }

      if (wsHub) {
        try {
          wsHub.sendJobHint(orderDoc.shopId.toString(), jobId, { payAtCounter: true });
        } catch (wsErr) {
          request.log.warn({ err: wsErr }, 'wsHub sendJobHint warning');
        }
      }
    }

    // 7. Client-safe response
    const clientSafeResponse = {
      orderId: orderDoc.orderId,
      status: orderDoc.status,
      jobId,
      payAtCounter: isPayAtCounter,
      paymentGateway: gateway,
      payuParams,
      paymentSessionId: orderDoc.paymentSessionId,
      amountPaise: pricing.amountPaise,
      amountRupees: (pricing.amountPaise / 100).toFixed(2),
      currency: pricing.currency,
      copies: orderDoc.printOptions.copies,
      pageCount: totalPages,
      cashfreeEnv: process.env.CASHFREE_ENV || 'SANDBOX',
      payuEnv: process.env.PAYU_ENV || 'TEST',
      createdAt: orderDoc.createdAt
    };

    if (idempotencyKey) {
      try {
        await db.collection<IdempotencyKeyDocument>('idempotencyKeys').insertOne({
          _id: new ObjectId(),
          key: idempotencyKey,
          scope: `order_create_${shopSlug}`,
          responsePayload: clientSafeResponse,
          createdAt: now
        });
      } catch (dupErr: any) {
        if (dupErr?.code !== 11000) throw dupErr;
      }
    }

    return reply.code(201).send(clientSafeResponse);
    } catch (err: any) {
      request.log.error({ err: { message: err?.message, stack: err?.stack, name: err?.name } }, 'Unexpected error creating order');
      const detail = err?.message || 'Order creation failed. Please try again.';
      return reply.code(500).send({ error: detail, retryable: true });
    }
  });

  // Verify Payment Status (Polled or called by frontend after Cashfree SDK modal completes)
  fastify.post<{ Params: { orderId: string } }>('/orders/:orderId/verify-payment', async (request, reply) => {
    const { orderId } = request.params;
    const order = await db.collection<OrderDocument>('orders').findOne({ orderId });

    if (!order) {
      return reply.code(404).send({ error: 'Order not found' });
    }

    if (['PAID', 'QUEUED', 'DOWNLOADING', 'PRINT_SUBMITTED', 'COMPLETED'].includes(order.status)) {
      const job = await db.collection<JobDocument>('jobs').findOne({ orderId });
      return reply.send({
        orderId: order.orderId,
        status: order.status,
        jobStatus: job?.status || 'QUEUED',
        jobId: job?.jobId,
        isPaid: true
      });
    }

    // For PayU or non-Cashfree gateways, status transitions happen via Webhook and SURL redirect
    const gateway = (process.env.PAYMENT_GATEWAY || 'payu').toLowerCase();
    if (gateway !== 'cashfree') {
      const paymentDoc = await db.collection('payments').findOne({ orderId, status: 'SUCCESS' });
      if (paymentDoc) {
        const fulfill = await fulfillPaidOrder({
          db,
          orderId: order.orderId,
          providerPaymentId: paymentDoc.providerPaymentId,
          providerEventId: paymentDoc.providerEventId,
          provider: 'payu',
          wsHub,
          reason: 'Verified PayU payment record'
        });
        const job = await db.collection<JobDocument>('jobs').findOne({ orderId });
        return reply.send({
          orderId: order.orderId,
          status: 'PAID',
          jobStatus: job?.status || 'QUEUED',
          jobId: fulfill.jobId,
          isPaid: true
        });
      }
      return reply.send({
        orderId: order.orderId,
        status: order.status,
        isPaid: false
      });
    }

    // Check with Cashfree API if Cashfree is the active gateway
    try {
      const cfStatus = await fetchCashfreeOrderStatus(order.providerOrderId || order.orderId);
      if (cfStatus.orderStatus === 'PAID') {
        const fulfill = await fulfillPaidOrder({
          db,
          orderId: order.orderId,
          providerPaymentId: cfStatus.cfOrderId,
          providerEventId: `verify_${Date.now()}`,
          rawPayload: cfStatus.paymentDetails,
          wsHub,
          reason: 'Verified through Cashfree API callback'
        });

        const job = await db.collection<JobDocument>('jobs').findOne({ orderId });
        return reply.send({
          orderId: order.orderId,
          status: 'PAID',
          jobStatus: job?.status || 'QUEUED',
          jobId: fulfill.jobId,
          isPaid: true
        });
      }

      return reply.send({
        orderId: order.orderId,
        status: order.status,
        cashfreeStatus: cfStatus.orderStatus,
        isPaid: false
      });
    } catch (err: any) {
      return reply.send({
        orderId: order.orderId,
        status: order.status,
        isPaid: false,
        error: err.message
      });
    }
  });

  // Sandbox / Test Payment Simulation
  fastify.post<{ Params: { orderId: string } }>('/orders/:orderId/simulate-sandbox-payment', async (request, reply) => {
    const isTestMode = process.env.CASHFREE_ENV === 'SANDBOX' || (process.env.PAYU_ENV || 'TEST') === 'TEST';
    if (!isTestMode) {
      return reply.code(403).send({ error: 'Sandbox simulation only permitted in TEST/SANDBOX mode' });
    }

    const { orderId } = request.params;
    const order = await db.collection<OrderDocument>('orders').findOne({ orderId });
    if (!order) {
      return reply.code(404).send({ error: 'Order not found' });
    }

    const fulfill = await fulfillPaidOrder({
      db,
      orderId: order.orderId,
      providerPaymentId: `sim_pay_${Date.now()}`,
      providerEventId: `sim_evt_${Date.now()}`,
      rawPayload: { simulated: true, mode: 'SANDBOX_ONE_CLICK' },
      wsHub,
      reason: 'Sandbox 1-Click Test Payment'
    });

    const job = await db.collection<JobDocument>('jobs').findOne({ orderId });
    return reply.send({
      success: true,
      orderId: order.orderId,
      status: 'PAID',
      jobStatus: job?.status || 'QUEUED',
      jobId: fulfill.jobId,
      isPaid: true
    });
  });

  // Get order status
  fastify.get<{ Params: { orderId: string } }>('/orders/:orderId', async (request, reply) => {
    const { orderId } = request.params;
    const order = await db.collection<OrderDocument>('orders').findOne({ orderId });

    if (!order) {
      return reply.code(404).send({ error: 'Order not found' });
    }

    const job = await db.collection<JobDocument>('jobs').findOne({ orderId });

    // Calculate queue position if job is in waiting state
    let queuePosition = 0;
    if (job && ['QUEUED', 'DOWNLOADING', 'PRINT_SUBMITTED'].includes(job.status)) {
      queuePosition = await db.collection<JobDocument>('jobs').countDocuments({
        shopId: order.shopId,
        status: { $in: ['QUEUED', 'DOWNLOADING', 'PRINT_SUBMITTED'] },
        createdAt: { $lt: job.createdAt }
      }) + 1;
    }

    return reply.send({
      orderId: order.orderId,
      status: order.status,
      jobStatus: job?.status,
      jobId: job?.jobId,
      payAtCounter: (order as any).payAtCounter ?? false,
      customerName: order.customerName || undefined,
      customerNote: order.customerNote || undefined,
      queuePosition: queuePosition > 0 ? queuePosition : undefined,
      failureReason: job?.failureReason,
      amountPaise: order.pricing.amountPaise,
      amountRupees: (order.pricing.amountPaise / 100).toFixed(2),
      currency: order.pricing.currency,
      copies: order.printOptions.copies,
      files: order.files.map(f => ({
        originalFilename: f.originalFilename,
        pageCount: f.pageCount,
        fileSize: f.fileSize,
        pageRange: (f as any).pageRange
      })),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt
    });
  });
};
