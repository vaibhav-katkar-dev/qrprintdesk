import { FastifyPluginAsync } from 'fastify';
import { Db, ObjectId } from 'mongodb';
import crypto from 'node:crypto';
import { transitionJobState } from '../services/stateMachine.js';
import {
  createEasySplitVendor,
  updateEasySplitVendor,
  createOnDemandTransfer,
  createEasySplitRefund,
  enableEasySplitSandboxSimulation,
  fetchOrderSettlements
} from '../services/cashfree.js';
import { JobDocument, ShopDocument, OrderDocument, SettlementDocument, LedgerDocument, BillingCyclePolicy, PlanPricingConfig, AdminUserDocument } from '../types.js';
import { getPlatformSubscriptionConfig, getShopSubscription, grantShopSubscription, invalidatePlatformSubscriptionConfigCache, VENDOR_PLANS } from '../services/subscription.js';
import { findActiveAdminUser, findActiveAdminByGoogle, markAdminGoogleLogin, normalizeAdminEmail, verifyAdminPassword } from '../services/adminUsers.js';
import { verifyGoogleIdToken } from '../services/googleAuth.js';

export const adminRoutes: FastifyPluginAsync<{ db: Db }> = async (fastify, opts) => {
  const db = opts.db;
  const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
  const hashAdminToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
  const isAdminAuthorized = async (token: string): Promise<boolean> => {
    if (!token || !token.startsWith('admin_token_')) return false;
    const session = await db.collection('admin_sessions').findOne({
      tokenHash: hashAdminToken(token),
      expiresAt: { $gt: new Date() }
    });
    if (!session || !session.email) return false;
    const adminUser = await findActiveAdminUser(db, session.email);
    return Boolean(adminUser);
  };

  const createAdminSession = async (adminUser: AdminUserDocument) => {
    const token = `admin_token_${crypto.randomBytes(24).toString('hex')}`;
    const now = new Date();
    await db.collection('admin_sessions').deleteMany({ expiresAt: { $lt: now } });
    await db.collection('admin_sessions').insertOne({
      tokenHash: hashAdminToken(token),
      email: adminUser.email,
      username: (adminUser.username || adminUser.email).slice(0, 80),
      role: String(adminUser.role || 'ADMIN').toUpperCase(),
      adminUserId: adminUser._id,
      createdAt: now,
      expiresAt: new Date(now.getTime() + ADMIN_SESSION_TTL_MS)
    });
    return {
      token,
      admin: {
        email: adminUser.email,
        username: adminUser.username || adminUser.email,
        role: String(adminUser.role || 'ADMIN').toUpperCase(),
        loginTime: now.toISOString()
      }
    };
  };

  const ACTIVE_ORDER_STATUSES = ['PAID', 'QUEUED', 'DOWNLOADING', 'PRINT_SUBMITTED', 'COMPLETED'] as const;
  const roundMoney = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

  const summarizeBillingHistory = (history: any[] = []) => {
    const entries = Array.isArray(history) ? history : [];
    const purchases = entries.filter((h) => h && h.plan && h.plan !== 'FREE' &&
      (h.status === 'PAID' || h.status === 'ADMIN' || Number(h.amountRupees) > 0));
    const paid = purchases.filter((h) => h.status === 'PAID');
    const admin = purchases.filter((h) => h.status === 'ADMIN');
    const sumAmount = (arr: any[]) => arr.reduce((s, h) => s + (Number(h?.amountRupees) || 0), 0);
    const lastTs = purchases
      .map((h) => new Date(h.date).getTime())
      .filter((t) => Number.isFinite(t))
      .sort((a, b) => b - a)[0];
    return {
      totalBilledRupees: roundMoney(entries.reduce((s, h) => s + (Number(h?.amountRupees) || 0), 0)),
      purchaseCount: purchases.length,
      paidPurchaseCount: paid.length,
      adminGrantCount: admin.length,
      paidRevenueRupees: roundMoney(sumAmount(paid)),
      adminGrantedRupees: roundMoney(sumAmount(admin)),
      lastPurchaseAt: lastTs ? new Date(lastTs) : null
    };
  };

  const getSubscriptionAnalytics = async () => {
    const shops = await db.collection<ShopDocument>('shops')
      .find({})
      .project({ name: 1, slug: 1, subscription: 1, subscriptionAccess: 1, isActive: 1, createdAt: 1 })
      .toArray();

    const now = Date.now();
    const currentPlanDistribution: Record<string, number> = {};
    const planPurchaseStats: Record<string, { purchases: number; paidPurchases: number; adminGrants: number; paidRevenueRupees: number; adminGrantedRupees: number }> = {};
    const cycleStats: Record<string, { purchases: number; paidRevenueRupees: number; adminGrantedRupees: number }> = {};
    const recentPurchases: any[] = [];

    let totalPlanPurchases = 0;
    let paidRevenueRupees = 0;
    let adminGrantedRupees = 0;
    let activePaidSubscribers = 0;
    let suspendedSubscribers = 0;

    for (const shop of shops) {
      const sub = shop.subscription;
      const plan = sub?.plan || 'FREE';
      const status = sub?.status || 'TRIAL';
      const expired = sub?.expiryDate ? new Date(sub.expiryDate).getTime() < now : false;
      const suspended = Boolean(shop.subscriptionAccess?.suspended) || status === 'SUSPENDED';
      const isPaidCurrent = plan !== 'FREE' && status === 'ACTIVE' && !expired;

      if (isPaidCurrent) activePaidSubscribers++;
      if (plan !== 'FREE' && suspended) suspendedSubscribers++;
      currentPlanDistribution[plan] = (currentPlanDistribution[plan] || 0) + 1;

      const history = Array.isArray(sub?.history) ? sub.history : [];
      for (const h of history) {
        if (!h || h.plan === 'FREE') continue;
        const isPurchase = h.status === 'PAID' || h.status === 'ADMIN' || Number(h.amountRupees) > 0;
        if (!isPurchase) continue;

        totalPlanPurchases++;
        const amt = Number(h.amountRupees) || 0;
        const isPaid = h.status === 'PAID';
        const isAdmin = h.status === 'ADMIN';
        if (isPaid) paidRevenueRupees += amt;
        if (isAdmin) adminGrantedRupees += amt;

        const purchasePlan = h.plan || plan;
        planPurchaseStats[purchasePlan] = planPurchaseStats[purchasePlan] || { purchases: 0, paidPurchases: 0, adminGrants: 0, paidRevenueRupees: 0, adminGrantedRupees: 0 };
        planPurchaseStats[purchasePlan].purchases++;
        if (isPaid) {
          planPurchaseStats[purchasePlan].paidPurchases++;
          planPurchaseStats[purchasePlan].paidRevenueRupees += amt;
        }
        if (isAdmin) {
          planPurchaseStats[purchasePlan].adminGrants++;
          planPurchaseStats[purchasePlan].adminGrantedRupees += amt;
        }

        const cycle = h.billingCycle === 'yearly' ? 'yearly' : 'monthly';
        cycleStats[cycle] = cycleStats[cycle] || { purchases: 0, paidRevenueRupees: 0, adminGrantedRupees: 0 };
        cycleStats[cycle].purchases++;
        if (isPaid) cycleStats[cycle].paidRevenueRupees += amt;
        if (isAdmin) cycleStats[cycle].adminGrantedRupees += amt;

        recentPurchases.push({
          shopId: shop._id.toString(),
          shopName: shop.name,
          shopSlug: shop.slug,
          plan: purchasePlan,
          planName: h.planName,
          billingCycle: cycle,
          amountRupees: amt,
          status: h.status,
          date: h.date,
          txnId: h.txnId,
          checkoutOrderId: h.checkoutOrderId,
          note: h.note
        });
      }
    }

    recentPurchases.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    const [pendingCheckouts, completedCheckouts] = await Promise.all([
      db.collection('subscription_checkouts').countDocuments({ status: 'PENDING' }),
      db.collection('subscription_checkouts').countDocuments({ status: 'COMPLETED' })
    ]);

    return {
      totalVendors: shops.length,
      activePaidSubscribers,
      suspendedSubscribers,
      currentPlanDistribution,
      planPurchaseStats,
      cycleStats,
      totalPlanPurchases,
      paidRevenueRupees: roundMoney(paidRevenueRupees),
      adminGrantedRupees: roundMoney(adminGrantedRupees),
      pendingCheckouts,
      completedCheckouts,
      recentPurchases: recentPurchases.slice(0, 12)
    };
  };

  // Security Guard: Check Admin Authorization for protected admin endpoints
  fastify.addHook('preHandler', async (request, reply) => {
    const url = request.url;
    // Allow login endpoint and public static check
    if (url.startsWith('/api/admin/auth/login') || url.startsWith('/api/admin/auth/google')) {
      return;
    }

    if (url.startsWith('/api/admin')) {
      const authHeader = (request.headers.authorization || request.headers['x-admin-key']) as string;
      const token = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';

      if (!(await isAdminAuthorized(token))) {
        return reply.code(401).send({ error: 'Unauthorized: Valid Admin Credentials Required' });
      }
    }
  });

  // Admin Auth Login (Mongo "admin" collection — email/password or Google)
  fastify.post<{
    Body: { email?: string; password?: string; username?: string };
  }>('/admin/auth/login', async (request, reply) => {
    const body = request.body || {};
    const email = normalizeAdminEmail(body.email || body.username || '');
    const password = String(body.password || '');
    if (!email || !password) {
      return reply.code(401).send({ error: 'Invalid admin credentials' });
    }

    const adminUser = await findActiveAdminUser(db, email);
    if (!adminUser || !verifyAdminPassword(password, adminUser.passwordHash)) {
      return reply.code(401).send({ error: 'Invalid admin credentials' });
    }

    const session = await createAdminSession(adminUser);
    return reply.send({ success: true, token: session.token, admin: session.admin });
  });

  // Admin Google Login — allowed only when the Google email/googleId exists in "admin" collection
  fastify.post<{
    Body: { credential?: string; idToken?: string };
  }>('/admin/auth/google', async (request, reply) => {
    const rawToken = request.body?.credential || request.body?.idToken || '';
    if (!rawToken) {
      return reply.code(400).send({ error: 'Missing Google credential' });
    }

    const verify = await verifyGoogleIdToken(rawToken);
    if (!verify.success || !verify.user) {
      return reply.code(401).send({ error: verify.error || 'Invalid Google credential' });
    }

    const adminUser = await findActiveAdminByGoogle(db, verify.user.email, verify.user.googleId);
    if (!adminUser) {
      return reply.code(403).send({ error: 'This Google account is not an admin' });
    }

    await markAdminGoogleLogin(db, adminUser, verify.user.googleId, verify.user.picture);
    const session = await createAdminSession(adminUser);
    return reply.send({
      success: true,
      token: session.token,
      admin: { ...session.admin, avatarUrl: verify.user.picture }
    });
  });

  // Financial Metrics & Dashboard Overview
  fastify.get('/admin/metrics', async (request, reply) => {
    const [
      totalShops,
      activeShops,
      totalOrders,
      totalPaidOrders,
      ledgerAggregation,
      settlementsCount,
      recentSettlements,
      subscriptionAnalytics
    ] = await Promise.all([
      db.collection('shops').countDocuments({}),
      db.collection('shops').countDocuments({ isActive: true }),
      db.collection('orders').countDocuments({}),
      db.collection('orders').countDocuments({ status: { $in: ['PAID', 'QUEUED', 'DOWNLOADING', 'PRINT_SUBMITTED', 'COMPLETED'] } }),
      db.collection<LedgerDocument>('ledger').aggregate([
        {
          $group: {
            _id: null,
            totalGrossPaise: { $sum: '$grossPaise' },
            totalPlatformFeePaise: { $sum: '$platformFeePaise' },
            totalVendorSharePaise: { $sum: '$vendorSharePaise' }
          }
        }
      ]).toArray(),
      db.collection('settlements').countDocuments({}),
      db.collection<SettlementDocument>('settlements').find({}).sort({ createdAt: -1 }).limit(10).toArray(),
      getSubscriptionAnalytics()
    ]);

    const gross = (ledgerAggregation[0]?.totalGrossPaise || 0) / 100;
    const platformRevenue = (ledgerAggregation[0]?.totalPlatformFeePaise || 0) / 100;
    const vendorPayouts = (ledgerAggregation[0]?.totalVendorSharePaise || 0) / 100;

    return reply.send({
      metrics: {
        totalShops,
        activeShops,
        totalOrders,
        totalPaidOrders,
        grossRevenueRupees: gross.toFixed(2),
        platformCommissionRupees: platformRevenue.toFixed(2),
        vendorPayoutsRupees: vendorPayouts.toFixed(2),
        settlementsLogged: settlementsCount
      },
      subscriptionAnalytics,
      recentSettlements
    });
  });

  // List all shops / vendors with Easy Split status & synced server subscription info
  fastify.get('/admin/vendors', async (request, reply) => {
    const shops = await db.collection<ShopDocument>('shops')
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    const vendors = await Promise.all(shops.map(async (s) => {
      const subInfo = await getShopSubscription(db, s._id);
      const billingStats = summarizeBillingHistory(subInfo.billingHistory);
      return {
        shopId: s._id.toString(),
        name: s.name,
        slug: s.slug,
        ownerEmail: s.ownerEmail,
        pricing: s.pricing,
        isActive: s.isActive,
        subscription: {
          plan: subInfo.subscription.plan,
          planName: subInfo.planConfig.name,
          billingCycle: subInfo.subscription.billingCycle,
          status: subInfo.subscription.status,
          ordersThisMonth: subInfo.subscription.ordersThisMonth,
          monthlyOrderLimit: subInfo.subscription.monthlyOrderLimit,
          monthlyOrderLimitOverride: subInfo.subscription.monthlyOrderLimitOverride,
          graceOrdersAllowed: subInfo.subscription.graceOrdersAllowed,
          startDate: subInfo.subscription.startDate,
          expiryDate: subInfo.subscription.expiryDate,
          lastUpgradeDate: subInfo.subscription.lastUpgradeDate,
          adminNote: subInfo.subscription.adminNote
        },
        billingStats,
        billingOverrides: s.billingOverrides || null,
        subscriptionAccess: s.subscriptionAccess || null,
        accessSuspended: Boolean(s.subscriptionAccess?.suspended) || subInfo.subscription.status === 'SUSPENDED',
        easySplit: s.easySplit || {
          vendorId: `CF_VEND_${s.slug.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 10)}`,
          status: 'NOT_REGISTERED',
          commissionPercent: 5.0,
          scheduleOption: 'T_PLUS_1'
        },
        createdAt: s.createdAt
      };
    }));

    return reply.send({ vendors });
  });

  // Full per-vendor detail: profile, subscription, billing history, orders, plan checkouts, settlements & analytics
  fastify.get<{ Params: { shopId: string } }>('/admin/vendors/:shopId/detail', async (request, reply) => {
    const { shopId } = request.params;
    if (!ObjectId.isValid(shopId)) return reply.code(400).send({ error: 'Invalid shopId' });
    const shop = await db.collection<ShopDocument>('shops').findOne({ _id: new ObjectId(shopId) });
    if (!shop) return reply.code(404).send({ error: 'Shop not found' });

    const subInfo = await getShopSubscription(db, shop._id);
    const billingStats = summarizeBillingHistory(subInfo.billingHistory);
    const paidStatuses = [...ACTIVE_ORDER_STATUSES];
    const easyVendorId = shop.easySplit?.vendorId;

    const [orders, orderAgg, checkouts, settlements] = await Promise.all([
      db.collection<OrderDocument>('orders')
        .find({ shopId: shop._id })
        .sort({ createdAt: -1 })
        .limit(50)
        .project({
          orderId: 1,
          customerName: 1,
          customerPhone: 1,
          pricing: 1,
          status: 1,
          payAtCounter: 1,
          providerOrderId: 1,
          createdAt: 1,
          updatedAt: 1
        })
        .toArray(),
      db.collection<OrderDocument>('orders').aggregate([
        { $match: { shopId: shop._id } },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            paidOrders: { $sum: { $cond: [{ $in: ['$status', paidStatuses] }, 1, 0] } },
            grossPaise: { $sum: { $cond: [{ $in: ['$status', paidStatuses] }, '$pricing.amountPaise', 0] } },
            platformFeePaise: { $sum: { $cond: [{ $in: ['$status', paidStatuses] }, '$pricing.platformFeePaise', 0] } },
            vendorSharePaise: { $sum: { $cond: [{ $in: ['$status', paidStatuses] }, '$pricing.vendorSharePaise', 0] } },
            lastOrderAt: { $max: '$createdAt' }
          }
        }
      ]).toArray(),
      db.collection('subscription_checkouts')
        .find({ shopId })
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray(),
      easyVendorId
        ? db.collection<SettlementDocument>('settlements')
            .find({ vendorId: easyVendorId })
            .sort({ createdAt: -1 })
            .limit(50)
            .toArray()
        : Promise.resolve([] as SettlementDocument[])
    ]);

    const agg = orderAgg[0] || {};
    const grossRupees = roundMoney((agg.grossPaise || 0) / 100);
    const paidOrders = Number(agg.paidOrders || 0);

    return reply.send({
      vendor: {
        shopId: shop._id.toString(),
        name: shop.name,
        slug: shop.slug,
        ownerEmail: shop.ownerEmail,
        contactPhone: shop.contactPhone,
        location: shop.location || null,
        pricing: shop.pricing,
        isActive: shop.isActive,
        subscriptionAccess: shop.subscriptionAccess || null,
        billingOverrides: shop.billingOverrides || null,
        easySplit: shop.easySplit || null,
        printOptions: shop.printOptions || null,
        createdAt: shop.createdAt,
        updatedAt: shop.updatedAt
      },
      subscription: subInfo.subscription,
      planConfig: subInfo.planConfig,
      billingPolicy: subInfo.billingPolicy,
      plans: subInfo.plans,
      usage: {
        usagePercent: subInfo.usagePercent,
        remainingOrders: subInfo.remainingOrders,
        daysRemaining: subInfo.daysRemaining,
        isNearLimit: subInfo.isNearLimit,
        isLimitReached: subInfo.isLimitReached,
        graceRemaining: subInfo.graceRemaining,
        canPrint: subInfo.canPrint,
        accessSuspended: subInfo.accessSuspended,
        totalBilledRupees: subInfo.totalBilledRupees
      },
      billingStats,
      billingHistory: subInfo.billingHistory,
      analytics: {
        totalOrders: Number(agg.totalOrders || 0),
        paidOrders,
        grossRevenueRupees: grossRupees,
        platformFeeRupees: roundMoney((agg.platformFeePaise || 0) / 100),
        vendorShareRupees: roundMoney((agg.vendorSharePaise || 0) / 100),
        avgOrderValueRupees: paidOrders > 0 ? roundMoney(grossRupees / paidOrders) : 0,
        lastOrderAt: agg.lastOrderAt || null
      },
      orders,
      subscriptionCheckouts: checkouts,
      settlements
    });
  });

  // Platform-wide subscription / plan purchase analytics
  fastify.get('/admin/analytics/subscriptions', async (_request, reply) => {
    return reply.send({ analytics: await getSubscriptionAnalytics() });
  });

  // ── Subscriber Management: per-shop plan, quota, access & price overrides ──
  fastify.put<{
    Params: { shopId: string };
  }>('/admin/vendors/:shopId/subscription', async (request, reply) => {
    const { shopId } = request.params;
    if (!ObjectId.isValid(shopId)) return reply.code(400).send({ error: 'Invalid shopId' });
    const shop = await db.collection<ShopDocument>('shops').findOne({ _id: new ObjectId(shopId) });
    if (!shop) return reply.code(404).send({ error: 'Shop not found' });

    const body = (request.body || {}) as any;
    const platformCfg = await getPlatformSubscriptionConfig(db);
    const now = new Date();
    const currentMonthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const PLAN_KEYS = ['FREE', 'STARTER', 'GROWTH', 'ENTERPRISE'] as const;
    const VALID_STATUS = ['ACTIVE', 'EXPIRED', 'TRIAL', 'SUSPENDED'];
    const parseDate = (v: any): Date | undefined => {
      if (v === null || v === undefined || v === '') return undefined;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? undefined : d;
    };

    let nextSub: any = shop.subscription ? { ...shop.subscription, history: [...(shop.subscription.history || [])] } : undefined;
    let subscriptionChanged = false;
    let nextAccess: any = shop.subscriptionAccess ? { ...shop.subscriptionAccess } : undefined;
    let accessChanged = false;
    let nextBilling: any = shop.billingOverrides ? JSON.parse(JSON.stringify(shop.billingOverrides)) : undefined;
    let billingChanged = false;

    // Access control (suspend / reactivate)
    if (body.access !== undefined) {
      accessChanged = true;
      if (body.access === null) {
        nextAccess = undefined;
      } else {
        nextAccess = nextAccess || {};
        if (typeof body.access.suspended === 'boolean') nextAccess.suspended = body.access.suspended;
        if (body.access.reason === null) delete nextAccess.reason;
        else if (typeof body.access.reason === 'string') nextAccess.reason = body.access.reason.trim().slice(0, 300) || undefined;
        nextAccess.updatedAt = now;
        nextAccess.updatedBy = 'admin';
      }
    }

    // Per-shop billing/price overrides (discounts)
    if (body.billingOverrides !== undefined) {
      billingChanged = true;
      if (body.billingOverrides === null) {
        nextBilling = undefined;
      } else {
        const incoming = body.billingOverrides || {};
        const existingPlans = nextBilling?.plans && typeof nextBilling.plans === 'object' ? nextBilling.plans : {};
        const plansOut: any = {};
        for (const key of PLAN_KEYS) {
          const existing = existingPlans[key];
          const inc = incoming.plans && typeof incoming.plans === 'object' ? incoming.plans[key] : undefined;
          if (inc === null) continue; // explicit clear for this plan
          if (inc && typeof inc === 'object') {
            const platformPlan = platformCfg.plans[key];
            const clean: any = {};
            const money = (v: any, max: number) => {
              const n = Number(v);
              if (!Number.isFinite(n) || n <= 0) return undefined;
              return Math.min(Math.max(1, Math.round(n)), Math.max(1, Math.round(max)));
            };
            const m = money(inc.monthlyPriceRupees, platformPlan?.monthlyPriceRupees ?? 100000);
            if (m !== undefined) clean.monthlyPriceRupees = m;
            const y = money(inc.yearlyPriceRupees, platformPlan?.yearlyPriceRupees ?? 1000000);
            if (y !== undefined) clean.yearlyPriceRupees = y;
            const d = Number(inc.discountPercent);
            if (Number.isFinite(d) && d > 0 && d <= 90) clean.discountPercent = Math.round(d * 100) / 100;
            if (typeof inc.note === 'string' && inc.note.trim()) clean.note = inc.note.trim().slice(0, 200);
            const exp = parseDate(inc.expiresAt);
            if (exp) clean.expiresAt = exp;
            if (Object.keys(clean).length > 0) {
              clean.updatedAt = now;
              plansOut[key] = clean;
            }
          } else if (existing) {
            plansOut[key] = existing;
          }
        }
        nextBilling = {
          plans: plansOut,
          notes: typeof incoming.notes === 'string' ? incoming.notes.trim().slice(0, 300) || undefined : nextBilling?.notes,
          updatedAt: now,
          updatedBy: 'admin'
        };
      }
    }

    // Subscription fields
    const wantsSubscriptionChange =
      body.plan !== undefined || body.status !== undefined || body.expiryDate !== undefined ||
      body.billingCycle !== undefined || body.monthlyOrderLimit !== undefined ||
      body.graceOrdersAllowed !== undefined || body.resetOrdersThisMonth === true ||
      body.adminNote !== undefined;

    if (wantsSubscriptionChange) {
      subscriptionChanged = true;
      if (!nextSub) {
        if (body.plan === undefined) {
          return reply.code(400).send({ error: 'No subscription exists for this shop; provide plan to create one.' });
        }
        const p = String(body.plan).toUpperCase();
        const plan = platformCfg.plans[p];
        if (!plan) return reply.code(400).send({ error: 'Invalid plan' });
        const cycle = body.billingCycle === 'yearly' ? 'yearly' : 'monthly';
        const days = cycle === 'yearly' ? 365 : 30;
        nextSub = {
          plan: p,
          billingCycle: cycle,
          status: body.status || (p === 'FREE' ? 'TRIAL' : 'ACTIVE'),
          startDate: now,
          expiryDate: new Date(now.getTime() + days * 24 * 60 * 60 * 1000),
          monthlyOrderLimit: plan.monthlyOrderLimit,
          ordersThisMonth: 0,
          lastResetMonth: currentMonthStr,
          graceOrdersAllowed: p === 'FREE' ? 10 : 25,
          history: []
        };
      }

      if (body.plan !== undefined) {
        const p = String(body.plan).toUpperCase();
        const plan = platformCfg.plans[p];
        if (!plan) return reply.code(400).send({ error: 'Invalid plan' });
        const cycle = body.billingCycle === 'yearly' || body.billingCycle === 'monthly'
          ? body.billingCycle
          : (nextSub.billingCycle || platformCfg.billingPolicy.defaultBillingCycle);
        const days = cycle === 'yearly' ? 365 : 30;
        const status = VALID_STATUS.includes(body.status) ? body.status : (p === 'FREE' ? 'TRIAL' : 'ACTIVE');
        nextSub.plan = p;
        nextSub.billingCycle = cycle;
        nextSub.status = status;
        nextSub.startDate = now;
        nextSub.expiryDate = body.expiryDate === null
          ? new Date('2099-12-31T23:59:59.000Z')
          : (parseDate(body.expiryDate) || new Date(now.getTime() + days * 24 * 60 * 60 * 1000));
        nextSub.monthlyOrderLimit = plan.monthlyOrderLimit;
        delete nextSub.monthlyOrderLimitOverride;
        nextSub.ordersThisMonth = 0;
        nextSub.lastResetMonth = currentMonthStr;
        nextSub.lastUpgradeDate = now;
        nextSub.graceOrdersAllowed = Number.isFinite(Number(body.graceOrdersAllowed))
          ? Math.max(0, Math.min(1000, Math.round(Number(body.graceOrdersAllowed))))
          : (p === 'FREE' ? 10 : 25);
      } else {
        if (body.status !== undefined) {
          if (!VALID_STATUS.includes(body.status)) return reply.code(400).send({ error: 'Invalid subscription status' });
          nextSub.status = body.status;
        }
        if (body.billingCycle !== undefined) {
          if (body.billingCycle !== 'monthly' && body.billingCycle !== 'yearly') return reply.code(400).send({ error: 'Invalid billingCycle' });
          nextSub.billingCycle = body.billingCycle;
        }
        if (body.expiryDate !== undefined) {
          const d = parseDate(body.expiryDate);
          if (d) nextSub.expiryDate = d;
        }
      }

      if (body.monthlyOrderLimit !== undefined) {
        if (body.monthlyOrderLimit === null) {
          delete nextSub.monthlyOrderLimitOverride;
          const plan = platformCfg.plans[nextSub.plan] || platformCfg.plans.FREE;
          nextSub.monthlyOrderLimit = plan.monthlyOrderLimit;
        } else {
          const n = Number(body.monthlyOrderLimit);
          if (!Number.isFinite(n) || n < 1 || n > 9999999) return reply.code(400).send({ error: 'Invalid monthlyOrderLimit' });
          nextSub.monthlyOrderLimitOverride = Math.round(n);
          nextSub.monthlyOrderLimit = Math.round(n);
        }
      }

      if (body.graceOrdersAllowed !== undefined && body.plan === undefined) {
        if (body.graceOrdersAllowed === null) delete nextSub.graceOrdersAllowed;
        else {
          const n = Number(body.graceOrdersAllowed);
          if (!Number.isFinite(n) || n < 0 || n > 1000) return reply.code(400).send({ error: 'Invalid graceOrdersAllowed' });
          nextSub.graceOrdersAllowed = Math.round(n);
        }
      }

      if (body.resetOrdersThisMonth === true) {
        nextSub.ordersThisMonth = 0;
        nextSub.lastResetMonth = currentMonthStr;
      }

      if (body.adminNote !== undefined) {
        if (body.adminNote === null || body.adminNote === '') delete nextSub.adminNote;
        else nextSub.adminNote = String(body.adminNote).slice(0, 300);
      }

      if (nextAccess && nextSub.status === 'SUSPENDED' && nextAccess.suspended === undefined) nextAccess.suspended = true;
      if (nextAccess && nextSub.status !== 'SUSPENDED' && body.access === undefined && shop.subscriptionAccess?.suspended && nextSub.status === 'ACTIVE') {
        nextAccess.suspended = false;
        accessChanged = true;
      }
    }

    const $set: any = { updatedAt: now };
    const $unset: any = {};
    if (subscriptionChanged) $set.subscription = nextSub;
    if (accessChanged) {
      if (nextAccess) {
        nextAccess.updatedAt = now;
        nextAccess.updatedBy = 'admin';
        $set.subscriptionAccess = nextAccess;
      } else {
        $unset.subscriptionAccess = '';
      }
    }
    if (billingChanged) {
      if (nextBilling) $set.billingOverrides = nextBilling;
      else $unset.billingOverrides = '';
    }

    await db.collection<ShopDocument>('shops').updateOne(
      { _id: shop._id },
      Object.keys($unset).length > 0 ? { $set, $unset } : { $set }
    );

    const subInfo = await getShopSubscription(db, shop._id);
    return reply.send({
      success: true,
      subscription: subInfo.subscription,
      planConfig: subInfo.planConfig,
      accessSuspended: subInfo.accessSuspended,
      billingOverrides: nextBilling || null,
      subscriptionAccess: nextAccess || null
    });
  });

  // Admin grant plan without payment (records ADMIN billing history)
  fastify.post<{
    Params: { shopId: string };
    Body: {
      planId?: string;
      billingCycle?: 'monthly' | 'yearly';
      amountRupees?: number;
      expiresInDays?: number;
      note?: string;
    };
  }>('/admin/vendors/:shopId/subscription/grant', async (request, reply) => {
    const { shopId } = request.params;
    if (!ObjectId.isValid(shopId)) return reply.code(400).send({ error: 'Invalid shopId' });
    const shop = await db.collection<ShopDocument>('shops').findOne({ _id: new ObjectId(shopId) });
    if (!shop) return reply.code(404).send({ error: 'Shop not found' });

    const body = request.body || {};
    const planId = String(body.planId || '').toUpperCase();
    if (!['STARTER', 'GROWTH', 'ENTERPRISE'].includes(planId)) {
      return reply.code(400).send({ error: 'planId must be STARTER, GROWTH, or ENTERPRISE' });
    }
    const billingCycle = body.billingCycle === 'yearly' ? 'yearly' : 'monthly';
    if (body.amountRupees !== undefined) {
      const amt = Number(body.amountRupees);
      if (!Number.isFinite(amt) || amt < 0 || amt > 1000000) return reply.code(400).send({ error: 'Invalid amountRupees' });
    }
    if (body.expiresInDays !== undefined) {
      const d = Number(body.expiresInDays);
      if (!Number.isFinite(d) || d < 1 || d > 3650) return reply.code(400).send({ error: 'Invalid expiresInDays' });
    }

    try {
      await grantShopSubscription({
        db,
        shopId: new ObjectId(shopId),
        planId: planId as 'STARTER' | 'GROWTH' | 'ENTERPRISE',
        billingCycle,
        amountRupees: body.amountRupees,
        expiresInDays: body.expiresInDays,
        adminNote: body.note,
        grantedBy: 'admin'
      });
      const subInfo = await getShopSubscription(db, new ObjectId(shopId));
      return reply.send({ success: true, subscription: subInfo.subscription, planConfig: subInfo.planConfig });
    } catch (err: any) {
      return reply.code(400).send({ error: err.message || 'Failed to grant subscription' });
    }
  });

  // ── Admin Plan Management & Purchase Policy Settings ─────────────────────
  fastify.get('/admin/plans', async (_request, reply) => {
    const cfg = await getPlatformSubscriptionConfig(db);
    return reply.send({
      billingPolicy: cfg.billingPolicy,
      plans: cfg.plans,
      updatedAt: cfg.updatedAt
    });
  });

  fastify.put<{
    Body: {
      billingPolicy?: {
        allowedBillingCycles?: BillingCyclePolicy;
        defaultBillingCycle?: 'monthly' | 'yearly';
      };
      plans?: Record<string, Partial<PlanPricingConfig>>;
    };
  }>('/admin/plans', async (request, reply) => {
    const body = request.body || {};
    const existing = await getPlatformSubscriptionConfig(db);

    // 1. Validate billing cycle policy
    let allowedBillingCycles: BillingCyclePolicy = existing.billingPolicy.allowedBillingCycles;
    if (body.billingPolicy?.allowedBillingCycles !== undefined) {
      const raw = body.billingPolicy.allowedBillingCycles;
      if (raw !== 'both' && raw !== 'yearly_only' && raw !== 'monthly_only') {
        return reply.code(400).send({ error: 'allowedBillingCycles must be both, yearly_only, or monthly_only' });
      }
      allowedBillingCycles = raw;
    }

    let defaultBillingCycle: 'monthly' | 'yearly' = existing.billingPolicy.defaultBillingCycle;
    if (body.billingPolicy?.defaultBillingCycle !== undefined) {
      if (body.billingPolicy.defaultBillingCycle !== 'monthly' && body.billingPolicy.defaultBillingCycle !== 'yearly') {
        return reply.code(400).send({ error: 'defaultBillingCycle must be monthly or yearly' });
      }
      defaultBillingCycle = body.billingPolicy.defaultBillingCycle;
    }
    if (allowedBillingCycles === 'yearly_only') defaultBillingCycle = 'yearly';
    if (allowedBillingCycles === 'monthly_only') defaultBillingCycle = 'monthly';

    // 2. Validate & sanitize each plan cleanly
    const updatedPlans: Record<string, PlanPricingConfig> = {};
    for (const key of ['FREE', 'STARTER', 'GROWTH', 'ENTERPRISE'] as const) {
      const cur = existing.plans[key] || VENDOR_PLANS[key];
      const inc = body.plans?.[key] || {};

      const name = typeof inc.name === 'string' && inc.name.trim()
        ? inc.name.trim().slice(0, 60)
        : cur.name;

      const limitRaw = inc.monthlyOrderLimit !== undefined ? Number(inc.monthlyOrderLimit) : cur.monthlyOrderLimit;
      if (!Number.isFinite(limitRaw) || limitRaw < 1 || limitRaw > 9999999) {
        return reply.code(400).send({ error: `Invalid monthlyOrderLimit for ${key} (must be between 1 and 9999999)` });
      }
      const monthlyOrderLimit = Math.round(limitRaw);

      if (key === 'FREE') {
        updatedPlans.FREE = {
          id: 'FREE',
          name,
          monthlyPriceRupees: 0,
          monthlyDiscountPriceRupees: null,
          yearlyPriceRupees: 0,
          yearlyDiscountPriceRupees: null,
          monthlyOrderLimit,
          features: Array.isArray(inc.features) && inc.features.length > 0 ? inc.features.slice(0, 10).map(f => String(f).trim()).filter(Boolean) : cur.features,
          popular: false,
          enabled: true
        };
        continue;
      }

      const mPrice = inc.monthlyPriceRupees !== undefined ? Number(inc.monthlyPriceRupees) : cur.monthlyPriceRupees;
      if (!Number.isFinite(mPrice) || mPrice < 1 || mPrice > 100000) {
        return reply.code(400).send({ error: `Invalid monthlyPriceRupees for ${key} (must be 1 - 100000)` });
      }

      let mDisc: number | null = cur.monthlyDiscountPriceRupees ?? null;
      if (inc.monthlyDiscountPriceRupees !== undefined) {
        if (inc.monthlyDiscountPriceRupees === null || (inc.monthlyDiscountPriceRupees as any) === '') {
          mDisc = null;
        } else {
          const parsedMDisc = Number(inc.monthlyDiscountPriceRupees);
          if (!Number.isFinite(parsedMDisc) || parsedMDisc < 1 || parsedMDisc >= mPrice) {
            return reply.code(400).send({
              error: `Monthly discount price for ${key} must be between Rs.1 and less than Rs.${mPrice}`
            });
          }
          mDisc = Math.round(parsedMDisc);
        }
      } else if (mDisc !== null && mDisc >= mPrice) {
        mDisc = null;
      }

      const yPrice = inc.yearlyPriceRupees !== undefined ? Number(inc.yearlyPriceRupees) : cur.yearlyPriceRupees;
      if (!Number.isFinite(yPrice) || yPrice < 1 || yPrice > 1000000) {
        return reply.code(400).send({ error: `Invalid yearlyPriceRupees for ${key} (must be 1 - 1000000)` });
      }

      let yDisc: number | null = cur.yearlyDiscountPriceRupees ?? null;
      if (inc.yearlyDiscountPriceRupees !== undefined) {
        if (inc.yearlyDiscountPriceRupees === null || (inc.yearlyDiscountPriceRupees as any) === '') {
          yDisc = null;
        } else {
          const parsedYDisc = Number(inc.yearlyDiscountPriceRupees);
          if (!Number.isFinite(parsedYDisc) || parsedYDisc < 1 || parsedYDisc >= yPrice) {
            return reply.code(400).send({
              error: `Yearly discount price for ${key} must be between Rs.1 and less than Rs.${yPrice}`
            });
          }
          yDisc = Math.round(parsedYDisc);
        }
      } else if (yDisc !== null && yDisc >= yPrice) {
        yDisc = null;
      }

      updatedPlans[key] = {
        id: key,
        name,
        monthlyPriceRupees: Math.round(mPrice),
        monthlyDiscountPriceRupees: mDisc,
        yearlyPriceRupees: Math.round(yPrice),
        yearlyDiscountPriceRupees: yDisc,
        monthlyOrderLimit,
        features: Array.isArray(inc.features) && inc.features.length > 0 ? inc.features.slice(0, 10).map(f => String(f).trim()).filter(Boolean) : cur.features,
        popular: typeof inc.popular === 'boolean' ? inc.popular : Boolean(cur.popular),
        enabled: typeof inc.enabled === 'boolean' ? inc.enabled : (cur.enabled !== false)
      };
    }

    const now = new Date();
    await db.collection('platform_settings').updateOne(
      { _id: 'subscription_config' as any },
      {
        $set: {
          _id: 'subscription_config',
          billingPolicy: { allowedBillingCycles, defaultBillingCycle },
          plans: updatedPlans,
          updatedAt: now
        }
      },
      { upsert: true }
    );

    invalidatePlatformSubscriptionConfigCache();
    const refreshed = await getPlatformSubscriptionConfig(db);
    return reply.send({
      success: true,
      billingPolicy: refreshed.billingPolicy,
      plans: refreshed.plans,
      updatedAt: refreshed.updatedAt
    });
  });

  // Step 1: Register Vendor with Easy Split (POST /easy-split/vendors)
  fastify.post<{
    Params: { shopId: string };
    Body: {
      accountNumber: string;
      ifsc: string;
      accountHolder: string;
      upiId?: string;
      pan?: string;
      businessName?: string;
      commissionPercent?: number;
      scheduleOption?: number; // 1 = T+1
    };
  }>('/admin/vendors/:shopId/register-easy-split', async (request, reply) => {
    const { shopId } = request.params;
    if (!ObjectId.isValid(shopId)) {
      return reply.code(400).send({ error: 'Invalid shopId' });
    }

    const shop = await db.collection<ShopDocument>('shops').findOne({ _id: new ObjectId(shopId) });
    if (!shop) {
      return reply.code(404).send({ error: 'Shop not found' });
    }

    const {
      accountNumber,
      ifsc,
      accountHolder,
      upiId,
      pan,
      businessName,
      commissionPercent = 5.0,
      scheduleOption = 1
    } = request.body || {};

    if (!accountNumber || !ifsc || !accountHolder) {
      return reply.code(400).send({ error: 'Missing required bank details: accountNumber, ifsc, and accountHolder are required' });
    }

    const vendorId = `CF_VEND_${shop.slug.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 10)}_${shop._id.toString().slice(-4).toUpperCase()}`;

    let cfResponse: any;
    try {
      cfResponse = await createEasySplitVendor({
        vendorId,
        name: accountHolder || shop.name,
        email: shop.ownerEmail || 'vendor@QrPrintDesk.local',
        phone: '9999999999',
        scheduleOption,
        bankDetails: {
          accountNumber,
          accountHolder,
          ifsc: ifsc.toUpperCase().trim()
        },
        upi: upiId ? { vpa: upiId.trim() } : undefined,
        kycDetails: pan ? {
          accountType: 'INDIVIDUAL',
          businessType: 'PROPRIETORSHIP',
          pan: pan.toUpperCase().trim()
        } : undefined
      });
    } catch (err: any) {
      request.log.warn({ err: err.message }, 'Cashfree Easy Split vendor registration warning/fallback');
      cfResponse = { status: 'SIMULATED', message: err.message };
    }

    const easySplitConfig = {
      vendorId,
      status: 'ACTIVE' as const,
      bankDetails: {
        accountNumber,
        ifsc: ifsc.toUpperCase().trim(),
        accountHolder,
        upiId: upiId?.trim()
      },
      kycDetails: pan ? {
        pan: pan.toUpperCase().trim(),
        businessName: businessName || shop.name,
        accountType: 'INDIVIDUAL' as const
      } : undefined,
      commissionPercent: Number(commissionPercent) || 5.0,
      scheduleOption: scheduleOption === 1 ? 'T_PLUS_1' : 'DAILY',
      cfResponse,
      updatedAt: new Date()
    };

    await db.collection<ShopDocument>('shops').updateOne(
      { _id: shop._id },
      {
        $set: {
          easySplit: easySplitConfig,
          updatedAt: new Date()
        }
      }
    );

    return reply.send({
      success: true,
      message: 'Vendor successfully registered on Cashfree Easy Split',
      vendorId,
      easySplit: easySplitConfig
    });
  });

  // Update Vendor Split Configuration (Commission %, Bank, Schedule)
  fastify.put<{
    Params: { shopId: string };
    Body: {
      commissionPercent?: number;
      scheduleOption?: string;
      status?: 'ACTIVE' | 'SUSPENDED' | 'PENDING';
      bankDetails?: {
        accountNumber?: string;
        ifsc?: string;
        upiId?: string;
        accountHolder?: string;
      };
    };
  }>('/admin/vendors/:shopId/split-config', async (request, reply) => {
    const { shopId } = request.params;
    if (!ObjectId.isValid(shopId)) {
      return reply.code(400).send({ error: 'Invalid shopId' });
    }

    const { commissionPercent, scheduleOption, status, bankDetails } = request.body || {};
    const updateFields: any = { updatedAt: new Date() };

    if (commissionPercent !== undefined) {
      updateFields['easySplit.commissionPercent'] = Number(commissionPercent);
    }
    if (scheduleOption) {
      updateFields['easySplit.scheduleOption'] = scheduleOption;
    }
    if (status) {
      updateFields['easySplit.status'] = status;
    }
    if (bankDetails) {
      if (bankDetails.accountNumber) updateFields['easySplit.bankDetails.accountNumber'] = bankDetails.accountNumber;
      if (bankDetails.ifsc) updateFields['easySplit.bankDetails.ifsc'] = bankDetails.ifsc.toUpperCase();
      if (bankDetails.accountHolder) updateFields['easySplit.bankDetails.accountHolder'] = bankDetails.accountHolder;
      if (bankDetails.upiId) updateFields['easySplit.bankDetails.upiId'] = bankDetails.upiId;
    }

    const result = await db.collection<ShopDocument>('shops').findOneAndUpdate(
      { _id: new ObjectId(shopId) },
      { $set: updateFields },
      { returnDocument: 'after' }
    );

    if (!result) {
      return reply.code(404).send({ error: 'Shop not found' });
    }

    return reply.send({
      success: true,
      message: 'Vendor Easy Split configuration updated',
      easySplit: result.easySplit
    });
  });

  // Track Payment Collections
  fastify.get<{
    Querystring: { limit?: string; status?: string };
  }>('/admin/payments', async (request, reply) => {
    const limit = Math.min(100, Math.max(1, parseInt(request.query.limit || '50', 10)));
    const query: any = {};
    if (request.query.status) query.status = request.query.status;

    const orders = await db.collection<OrderDocument>('orders')
      .find(query)
      .sort({ createdAt: -1 })
      .limit(limit)
      .project({
        orderId: 1,
        shopId: 1,
        customerName: 1,
        customerPhone: 1,
        pricing: 1,
        orderSplits: 1,
        status: 1,
        providerOrderId: 1,
        createdAt: 1
      })
      .toArray();

    return reply.send({ payments: orders });
  });

  // Track Settlements & Reconciliations
  fastify.get<{
    Querystring: { vendorId?: string; limit?: string };
  }>('/admin/settlements', async (request, reply) => {
    const limit = Math.min(100, Math.max(1, parseInt(request.query.limit || '50', 10)));
    const query: any = {};
    if (request.query.vendorId) query.vendorId = request.query.vendorId;

    const settlements = await db.collection<SettlementDocument>('settlements')
      .find(query)
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();

    return reply.send({ settlements });
  });

  // Step 4: Manage On-Demand Transfers
  fastify.post<{
    Body: {
      vendorId: string;
      amountRupees: number;
      remarks?: string;
    };
  }>('/admin/transfers/on-demand', async (request, reply) => {
    const { vendorId, amountRupees, remarks } = request.body || {};
    if (!vendorId || !amountRupees || amountRupees <= 0) {
      return reply.code(400).send({ error: 'Valid vendorId and positive amountRupees are required' });
    }

    const transferId = `trf_od_${Date.now()}`;
    let cfResult: any;

    try {
      cfResult = await createOnDemandTransfer({
        vendorId,
        amount: amountRupees,
        transferId,
        remarks: remarks || 'Admin on-demand transfer'
      });
    } catch (err: any) {
      request.log.warn({ err: err.message }, 'Cashfree on-demand transfer warning/fallback');
      cfResult = { status: 'SIMULATED', message: err.message };
    }

    const settlementDoc: SettlementDocument = {
      _id: new ObjectId(),
      settlementId: transferId,
      vendorId,
      eventType: 'ON_DEMAND_TRANSFER',
      amountRupees,
      status: cfResult.status === 'SUCCESS' || cfResult.status === 'SIMULATED' ? 'SUCCESS' : 'INITIATED',
      transferRemark: remarks || 'Admin initiated on-demand transfer',
      rawWebhookData: cfResult,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    await db.collection('settlements').insertOne(settlementDoc);

    return reply.send({
      success: true,
      message: 'On-demand transfer executed successfully',
      transferId,
      settlement: settlementDoc
    });
  });

  // Step 4: Manage Refunds with Split Reversal
  fastify.post<{
    Params: { orderId: string };
    Body: {
      refundAmount: number;
      refundNote?: string;
      reverseVendorSplit?: boolean;
    };
  }>('/admin/orders/:orderId/refund', async (request, reply) => {
    const { orderId } = request.params;
    const { refundAmount, refundNote, reverseVendorSplit = true } = request.body || {};

    const order = await db.collection<OrderDocument>('orders').findOne({ orderId });
    if (!order) {
      return reply.code(404).send({ error: 'Order not found' });
    }

    const amt = refundAmount || order.pricing.amountPaise / 100;
    const splits: any[] = [];
    if (reverseVendorSplit && order.orderSplits && order.orderSplits.length > 0) {
      for (const s of order.orderSplits) {
        splits.push({
          vendor_id: s.vendorId,
          amount: s.amount
        });
      }
    }

    let refundResult: any;
    try {
      refundResult = await createEasySplitRefund({
        orderId: order.providerOrderId || order.orderId,
        refundAmount: amt,
        refundNote: refundNote || 'Admin order cancellation refund',
        split: splits.length > 0 ? splits : undefined
      });
    } catch (err: any) {
      request.log.warn({ err: err.message }, 'Refund fallback');
      refundResult = { status: 'SIMULATED', message: err.message };
    }

    // Update order status & record audit
    const now = new Date();
    await db.collection<OrderDocument>('orders').updateOne(
      { orderId },
      {
        $set: { status: 'REFUND_PENDING', updatedAt: now },
        $push: {
          auditTrail: {
            actor: 'admin',
            from: order.status,
            to: 'REFUND_PENDING',
            reason: `Admin refund initiated: â‚¹${amt} - ${refundNote || ''}`,
            time: now
          }
        }
      }
    );

    // Record settlement adjustment
    await db.collection('settlements').insertOne({
      _id: new ObjectId(),
      settlementId: `ref_${Date.now()}`,
      orderId,
      vendorId: order.orderSplits?.[0]?.vendorId || 'PLATFORM',
      eventType: 'REFUND_ADJUSTMENT',
      amountRupees: amt,
      status: 'SUCCESS',
      transferRemark: refundNote || 'Customer refund adjustment',
      rawWebhookData: refundResult,
      createdAt: now,
      updatedAt: now
    });

    return reply.send({
      success: true,
      message: 'Refund initiated and recorded',
      orderId,
      refundAmount: amt,
      result: refundResult
    });
  });

  // Enable Easy Split Sandbox Simulation
  fastify.post('/admin/easy-split/simulation/enable', async (request, reply) => {
    try {
      const res = await enableEasySplitSandboxSimulation();
      return reply.send({ success: true, message: 'Easy Split sandbox simulation enabled', data: res });
    } catch (err: any) {
      return reply.code(500).send({ error: 'Failed to enable sandbox simulation: ' + err.message });
    }
  });

  // Existing Shop and Job admin routes preserved
  fastify.get('/admin/shops', async (request, reply) => {
    const shops = await db.collection<ShopDocument>('shops')
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    return reply.send({
      shops: shops.map((s) => ({
        shopId: s._id.toString(),
        name: s.name,
        slug: s.slug,
        ownerEmail: s.ownerEmail,
        pricing: s.pricing,
        isActive: s.isActive,
        easySplit: s.easySplit,
        createdAt: s.createdAt
      }))
    });
  });

  fastify.get<{
    Querystring: {
      status?: string;
      shopId?: string;
      limit?: string;
    };
  }>('/admin/jobs', async (request, reply) => {
    const { status, shopId, limit } = request.query;
    const query: any = {};

    if (status) {
      query.status = status;
    } else {
      query.status = { $in: ['QUEUED', 'DOWNLOADING', 'MANUAL_REVIEW', 'FAILED', 'REFUND_PENDING'] };
    }

    if (shopId && ObjectId.isValid(shopId)) {
      query.shopId = new ObjectId(shopId);
    }

    const maxLimit = Math.min(100, Math.max(1, parseInt(limit || '20', 10)));
    const jobs = await db.collection<JobDocument>('jobs')
      .find(query)
      .sort({ updatedAt: -1 })
      .limit(maxLimit)
      .toArray();

    return reply.send({ jobs });
  });

  fastify.post<{
    Params: { jobId: string };
    Body: {
      action: 'REQUEUE' | 'CANCEL' | 'MARK_REFUND';
      reason?: string;
    };
  }>('/admin/jobs/:jobId/resolve-review', async (request, reply) => {
    const { jobId } = request.params;
    const { action, reason } = request.body || {};

    const job = await db.collection<JobDocument>('jobs').findOne({ jobId });
    if (!job) {
      return reply.code(404).send({ error: 'Job not found' });
    }

    if (job.status !== 'MANUAL_REVIEW') {
      return reply.code(400).send({
        error: `Only jobs in MANUAL_REVIEW can be manually resolved. Current status: ${job.status}`
      });
    }

    let targetState: any;
    if (action === 'REQUEUE') {
      targetState = 'QUEUED';
    } else if (action === 'CANCEL') {
      targetState = 'CANCELLED';
    } else if (action === 'MARK_REFUND') {
      targetState = 'REFUND_PENDING';
    } else {
      return reply.code(400).send({
        error: 'Invalid action. Allowed actions on MANUAL_REVIEW: REQUEUE, CANCEL, MARK_REFUND'
      });
    }

    const result = await transitionJobState({
      db,
      jobId,
      expectedState: 'MANUAL_REVIEW',
      targetState,
      actor: 'admin',
      reason: reason || `Admin action: ${action}`
    });

    if (!result.success) {
      return reply.code(409).send({ error: result.error });
    }

    return reply.send({
      success: true,
      jobId,
      status: result.job?.status
    });
  });
};
