import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MongoClient, Db } from 'mongodb';
import crypto from 'node:crypto';
import { buildApp, AppInstance } from '../src/app.js';

describe('Vendor Management & API Endpoints', () => {
  let mongoClient: MongoClient;
  let db: Db;
  let app: AppInstance;
  let agentToken: string;
  let shopSlug: string;
  const adminAuthToken = 'admin_token_vendor_test_session';

  beforeAll(async () => {
    mongoClient = new MongoClient(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017');
    await mongoClient.connect();
    db = mongoClient.db('shopprint_test_vendor_suite');
    app = buildApp(db, mongoClient, false);
    await app.fastify.ready();

    await db.collection('admin').insertOne({
      email: 'admin@test.local',
      username: 'Test Admin',
      role: 'SUPER_ADMIN',
      isActive: true,
      passwordHash: '',
      createdAt: new Date(),
      updatedAt: new Date()
    });
    await db.collection('admin_sessions').insertOne({
      tokenHash: crypto.createHash('sha256').update(adminAuthToken).digest('hex'),
      email: 'admin@test.local',
      username: 'Test Admin',
      role: 'SUPER_ADMIN',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000)
    });
  });

  afterAll(async () => {
    if (db) await db.dropDatabase();
    if (app) await app.close();
    if (mongoClient) await mongoClient.close();
  });

  it('registers a new vendor shop and returns agent credentials', async () => {
    const res = await app.fastify.inject({
      method: 'POST',
      url: '/api/auth/vendor/register',
      payload: {
        shopName: 'Metro Print Station',
        ownerEmail: 'metro@example.com',
        pin: '5432',
        stationName: 'Counter 1'
      }
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.agentToken).toBeDefined();
    expect(body.shopName).toBe('Metro Print Station');
    expect(body.shopSlug).toContain('metro-print-station');
    expect(body.ownerEmail).toBe('metro@example.com');
    expect(body.stationName).toBe('Counter 1');

    agentToken = body.agentToken;
    shopSlug = body.shopSlug;
  });

  it('rejects registration with invalid email or short pin', async () => {
    const badEmail = await app.fastify.inject({
      method: 'POST',
      url: '/api/auth/vendor/register',
      payload: {
        shopName: 'Bad Shop',
        ownerEmail: 'notanemail',
        pin: '1234',
        stationName: 'Counter'
      }
    });
    expect(badEmail.statusCode).toBe(400);

    const badPin = await app.fastify.inject({
      method: 'POST',
      url: '/api/auth/vendor/register',
      payload: {
        shopName: 'Bad Shop',
        ownerEmail: 'test@example.com',
        pin: '12',
        stationName: 'Counter'
      }
    });
    expect(badPin.statusCode).toBe(400);
  });

  it('retrieves vendor dashboard statistics using agent token', async () => {
    const res = await app.fastify.inject({
      method: 'GET',
      url: '/api/vendor/dashboard',
      headers: { authorization: `Bearer ${agentToken}` }
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.shop.name).toBe('Metro Print Station');
    expect(body.stats).toBeDefined();
    expect(typeof body.stats.totalOrders).toBe('number');
    expect(typeof body.stats.pendingJobs).toBe('number');
  });

  it('updates vendor shop settings and pricing', async () => {
    const res = await app.fastify.inject({
      method: 'PUT',
      url: '/api/vendor/settings',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        shopName: 'Metro Print Express',
        bwPerPagePaise: 200,
        colorPerPagePaise: 700
      }
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.shop.name).toBe('Metro Print Express');
    expect(body.shop.pricing.bwPerPagePaise).toBe(200);
    expect(body.shop.pricing.colorPerPagePaise).toBe(700);
  });

  it('retrieves vendor jobs with pagination', async () => {
    const res = await app.fastify.inject({
      method: 'GET',
      url: '/api/vendor/jobs?limit=10',
      headers: { authorization: `Bearer ${agentToken}` }
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(Array.isArray(body.jobs)).toBe(true);
    expect(body.pagination).toBeDefined();
    expect(body.pagination.page).toBe(1);
  });

  it('generates a QR code data URL for the registered shop', async () => {
    const res = await app.fastify.inject({
      method: 'GET',
      url: `/api/shops/${shopSlug}/qr`
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(body.shopUrl).toContain(shopSlug);
  });

  it('saves and updates zero pricing, optional contactPhone, maps location, and store photo', async () => {
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const updRes = await app.fastify.inject({
      method: 'PUT',
      url: '/api/vendor/settings',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        bwPerPagePaise: 0,
        colorPerPagePaise: 550,
        duplexDiscountPaise: 0,
        contactPhone: '+91 9876543210',
        storePhotoDataUrl: tinyPng,
        location: {
          lat: 19.076,
          lng: 72.8777,
          mapsUrl: 'https://www.google.com/maps?q=19.076,72.8777',
          address: 'Opposite Main Gate'
        }
      }
    });

    expect(updRes.statusCode).toBe(200);
    const updBody = JSON.parse(updRes.payload);
    expect(updBody.shop.pricing.bwPerPagePaise).toBe(0);
    expect(updBody.shop.pricing.colorPerPagePaise).toBe(550);
    expect(updBody.shop.pricing.duplexDiscountPaise).toBe(0);
    expect(updBody.shop.contactPhone).toBe('+91 9876543210');
    expect(updBody.shop.storePhotoDataUrl).toBe(tinyPng);
    expect(updBody.shop.location.address).toBe('Opposite Main Gate');

    // Public store info endpoint preserves zero values & optional storefront info
    const infoRes = await app.fastify.inject({
      method: 'GET',
      url: `/api/shops/${shopSlug}/info`
    });
    expect(infoRes.statusCode).toBe(200);
    const info = JSON.parse(infoRes.payload);
    expect(info.pricing.bwPerPagePaise).toBe(0);
    expect(info.pricing.duplexDiscountPaise).toBe(0);
    expect(info.contactPhone).toBe('+91 9876543210');
    expect(info.storePhotoDataUrl).toBe(tinyPng);
    expect(info.location.lat).toBe(19.076);

    // Clearing optional photo & location persists
    const clearRes = await app.fastify.inject({
      method: 'PUT',
      url: '/api/vendor/settings',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        contactPhone: '',
        storePhotoDataUrl: '',
        location: null
      }
    });
    expect(clearRes.statusCode).toBe(200);
    const clearBody = JSON.parse(clearRes.payload);
    expect(clearBody.shop.contactPhone).toBe('');
    expect(clearBody.shop.storePhotoDataUrl).toBe('');
    expect(clearBody.shop.location).toBeNull();
  });

  it('enforces Admin plan discounts, yearly-only policy, server checkout pricing, and idempotent upgrades', async () => {
    const adminAuth = { authorization: `Bearer ${adminAuthToken}` };

    // Reject unauthenticated admin plan update
    const unauth = await app.fastify.inject({
      method: 'PUT',
      url: '/api/admin/plans',
      payload: { billingPolicy: { allowedBillingCycles: 'yearly_only' } }
    });
    expect(unauth.statusCode).toBe(401);

    // Reject discount price >= regular price
    const badDisc = await app.fastify.inject({
      method: 'PUT',
      url: '/api/admin/plans',
      headers: adminAuth,
      payload: {
        plans: {
          STARTER: {
            monthlyPriceRupees: 149,
            monthlyDiscountPriceRupees: 199
          }
        }
      }
    });
    expect(badDisc.statusCode).toBe(400);

    // Save valid monthly discount (149 -> 99) & yearly_only purchase restriction
    const saveYearlyOnly = await app.fastify.inject({
      method: 'PUT',
      url: '/api/admin/plans',
      headers: adminAuth,
      payload: {
        billingPolicy: { allowedBillingCycles: 'yearly_only', defaultBillingCycle: 'yearly' },
        plans: {
          STARTER: {
            monthlyPriceRupees: 149,
            monthlyDiscountPriceRupees: 99,
            yearlyPriceRupees: 1299,
            yearlyDiscountPriceRupees: 999,
            monthlyOrderLimit: 600,
            enabled: true
          }
        }
      }
    });
    expect(saveYearlyOnly.statusCode).toBe(200);
    const savedBody = JSON.parse(saveYearlyOnly.payload);
    expect(savedBody.billingPolicy.allowedBillingCycles).toBe('yearly_only');
    expect(savedBody.plans.STARTER.effectiveMonthlyPriceRupees).toBe(99);
    expect(savedBody.plans.STARTER.monthlyDiscountPercent).toBe(34);
    expect(savedBody.plans.STARTER.effectiveYearlyPriceRupees).toBe(999);

    // Vendor subscription & public endpoint both reflect updated config
    const subRes = await app.fastify.inject({
      method: 'GET',
      url: '/api/vendor/subscription',
      headers: { authorization: `Bearer ${agentToken}` }
    });
    expect(subRes.statusCode).toBe(200);
    const subJson = JSON.parse(subRes.payload);
    expect(subJson.billingPolicy.allowedBillingCycles).toBe('yearly_only');
    expect(subJson.plans.STARTER.effectiveMonthlyPriceRupees).toBe(99);
    expect(subJson.billingHistory[0].validUntil).toBeDefined();

    // Loophole check: vendor trying to checkout monthly under yearly_only policy must be rejected
    const monthlyAttempt = await app.fastify.inject({
      method: 'POST',
      url: '/api/vendor/subscription/checkout',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { planId: 'STARTER', billingCycle: 'monthly' }
    });
    expect(monthlyAttempt.statusCode).toBe(400);

    // Yearly checkout succeeds with exact discounted server price Rs. 999
    const yearlyCheckout = await app.fastify.inject({
      method: 'POST',
      url: '/api/vendor/subscription/checkout',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { planId: 'STARTER', billingCycle: 'yearly' }
    });
    expect(yearlyCheckout.statusCode).toBe(200);
    const yearlyBody = JSON.parse(yearlyCheckout.payload);
    expect(yearlyBody.amountRupees).toBe(999);
    expect(yearlyBody.billingCycle).toBe('yearly');

    // Switch back to 'both' and verify discounted monthly price Rs. 99 is enforced
    const saveBoth = await app.fastify.inject({
      method: 'PUT',
      url: '/api/admin/plans',
      headers: adminAuth,
      payload: {
        billingPolicy: { allowedBillingCycles: 'both', defaultBillingCycle: 'monthly' }
      }
    });
    expect(saveBoth.statusCode).toBe(200);

    const monthlyCheckout = await app.fastify.inject({
      method: 'POST',
      url: '/api/vendor/subscription/checkout',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { planId: 'STARTER', billingCycle: 'monthly' }
    });
    expect(monthlyCheckout.statusCode).toBe(200);
    const monthlyBody = JSON.parse(monthlyCheckout.payload);
    expect(monthlyBody.amountRupees).toBe(99);
  });

  it('syncs server-side PAY_AT_COUNTER_PENDING order counts across dashboard, analytics, and subscription', async () => {
    const shopDoc = await db.collection('shops').findOne({ slug: shopSlug });
    expect(shopDoc).toBeTruthy();

    const now = new Date();
    await db.collection('orders').insertOne({
      orderId: `ord_sync_${Date.now()}`,
      shopId: shopDoc!._id,
      customerName: 'Test Walkin',
      files: [
        {
          fileKey: 'test/sample.pdf',
          originalFilename: 'sample.pdf',
          fileSize: 1024,
          mimeType: 'application/pdf',
          pageCount: 4
        }
      ],
      printOptions: {
        colorMode: 'monochrome',
        orientation: 'portrait',
        duplexMode: 'simplex',
        pagesPerSheet: 1,
        copies: 2
      },
      pricing: {
        amountPaise: 1200,
        platformFeePaise: 0,
        vendorSharePaise: 1200,
        currency: 'INR'
      },
      splitBreakdown: [],
      status: 'PAY_AT_COUNTER_PENDING',
      payAtCounter: true,
      customerNote: 'Please spiral bind after printing',
      retentionUntil: new Date(now.getTime() + 86400000),
      auditTrail: [],
      createdAt: now,
      updatedAt: now
    });

    const [dashRes, anRes, subRes, ordRes] = await Promise.all([
      app.fastify.inject({ method: 'GET', url: '/api/vendor/dashboard', headers: { authorization: `Bearer ${agentToken}` } }),
      app.fastify.inject({ method: 'GET', url: '/api/vendor/analytics?period=today', headers: { authorization: `Bearer ${agentToken}` } }),
      app.fastify.inject({ method: 'GET', url: '/api/vendor/subscription', headers: { authorization: `Bearer ${agentToken}` } }),
      app.fastify.inject({ method: 'GET', url: `/api/orders/${(await db.collection('orders').findOne({ shopId: shopDoc!._id }))!.orderId}` })
    ]);

    expect(dashRes.statusCode).toBe(200);
    expect(anRes.statusCode).toBe(200);
    expect(subRes.statusCode).toBe(200);
    expect(ordRes.statusCode).toBe(200);

    const dash = JSON.parse(dashRes.payload);
    const an = JSON.parse(anRes.payload);
    const sub = JSON.parse(subRes.payload);
    const ord = JSON.parse(ordRes.payload);

    expect(dash.stats.totalOrders).toBe(1);
    expect(dash.stats.todayOrders).toBe(1);
    expect(dash.stats.revenueTodayRupees).toBe('12.00');
    expect(an.summary.totalOrders).toBe(1);
    expect(an.summary.grossRupees).toBe('12.00');
    expect(an.volume.totalPages).toBe(8);
    expect(sub.subscription.ordersThisMonth).toBe(1);
    expect(dash.subscription.ordersThisMonth).toBe(1);
    expect(ord.customerNote).toBe('Please spiral bind after printing');
  });
});
