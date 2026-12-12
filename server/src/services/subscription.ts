import { Db, ObjectId } from 'mongodb';
import {
  BillingCyclePolicy,
  BillingHistoryEntry,
  BillingPolicyConfig,
  PlanPricingConfig,
  PlatformSubscriptionConfig,
  ShopBillingOverrides,
  ShopDocument,
  ShopPlanPriceOverride,
  VendorSubscription
} from '../types.js';

export interface PlanConfig extends PlanPricingConfig {
  effectiveMonthlyPriceRupees: number;
  effectiveYearlyPriceRupees: number;
  monthlyDiscountPercent: number;
  yearlyDiscountPercent: number;
  annualSavingsVsMonthlyPercent: number;
}

export const ACTIVE_ORDER_STATUSES = [
  'PAY_AT_COUNTER_PENDING',
  'PAID',
  'QUEUED',
  'DOWNLOADING',
  'PRINT_SUBMITTED',
  'COMPLETED'
] as const;

export const DEFAULT_BILLING_POLICY: BillingPolicyConfig = {
  allowedBillingCycles: 'both',
  defaultBillingCycle: 'monthly'
};

export const VENDOR_PLANS: Record<string, PlanPricingConfig> = {
  FREE: {
    id: 'FREE',
    name: 'Free Starter Trial',
    monthlyPriceRupees: 0,
    monthlyDiscountPriceRupees: null,
    yearlyPriceRupees: 0,
    yearlyDiscountPriceRupees: null,
    monthlyOrderLimit: 100,
    enabled: true,
    features: [
      'Up to 100 orders / month',
      '1 Windows Desktop Print Station',
      'Downloadable Counter QR Standee Poster',
      'Counter Cash & Manual UPI confirmation',
      'Selective 2-on-1 sheet merging',
      'Android Share-to-Print app ready'
    ]
  },
  STARTER: {
    id: 'STARTER',
    name: 'Starter Xerox',
    monthlyPriceRupees: 149,
    monthlyDiscountPriceRupees: null,
    yearlyPriceRupees: 1299,
    yearlyDiscountPriceRupees: null,
    monthlyOrderLimit: 500,
    enabled: true,
    features: [
      'Up to 500 orders / month',
      'Automated FIFO print spooling',
      'Per-document color, copies & range editor',
      'Built-in instant PDF & photo viewer',
      'Daily order & page analytics'
    ]
  },
  GROWTH: {
    id: 'GROWTH',
    name: 'Growth Shop',
    monthlyPriceRupees: 349,
    monthlyDiscountPriceRupees: null,
    yearlyPriceRupees: 2999,
    yearlyDiscountPriceRupees: null,
    monthlyOrderLimit: 1500,
    popular: true,
    enabled: true,
    features: [
      'Up to 1,500 orders / month',
      'Real-time rush hour & sales analytics',
      '300 DPI mobile photo auto-enhancement',
      'Priority FIFO spooling queue',
      'Multi-doc 2-on-1 merge & stamp margin mode',
      'Dedicated onboarding support'
    ]
  },
  ENTERPRISE: {
    id: 'ENTERPRISE',
    name: 'High-Volume Pro',
    monthlyPriceRupees: 699,
    monthlyDiscountPriceRupees: null,
    yearlyPriceRupees: 5999,
    yearlyDiscountPriceRupees: null,
    monthlyOrderLimit: 999999,
    enabled: true,
    features: [
      'Unlimited orders / month',
      'Per-job Windows printer routing',
      'Complete order & billing history',
      'High-capacity local document cache',
      'Android Share-to-Print intake ready',
      'Priority developer support'
    ]
  }
};

export function resolvePlanPricing(raw: PlanPricingConfig): PlanConfig {
  const mRegular = Math.max(0, Number(raw.monthlyPriceRupees) || 0);
  const mDisc =
    raw.monthlyDiscountPriceRupees !== null &&
    raw.monthlyDiscountPriceRupees !== undefined &&
    Number(raw.monthlyDiscountPriceRupees) > 0 &&
    Number(raw.monthlyDiscountPriceRupees) < mRegular
      ? Number(raw.monthlyDiscountPriceRupees)
      : null;

  const yRegular = Math.max(0, Number(raw.yearlyPriceRupees) || 0);
  const yDisc =
    raw.yearlyDiscountPriceRupees !== null &&
    raw.yearlyDiscountPriceRupees !== undefined &&
    Number(raw.yearlyDiscountPriceRupees) > 0 &&
    Number(raw.yearlyDiscountPriceRupees) < yRegular
      ? Number(raw.yearlyDiscountPriceRupees)
      : null;

  const effectiveMonthlyPriceRupees = mDisc !== null ? mDisc : mRegular;
  const effectiveYearlyPriceRupees = yDisc !== null ? yDisc : yRegular;

  const monthlyDiscountPercent =
    mDisc !== null && mRegular > 0
      ? Math.round(((mRegular - mDisc) / mRegular) * 100)
      : 0;

  const yearlyDiscountPercent =
    yDisc !== null && yRegular > 0
      ? Math.round(((yRegular - yDisc) / yRegular) * 100)
      : 0;

  const annualFullCost = effectiveMonthlyPriceRupees * 12;
  const annualSavingsVsMonthlyPercent =
    annualFullCost > 0 && effectiveYearlyPriceRupees < annualFullCost
      ? Math.round(((annualFullCost - effectiveYearlyPriceRupees) / annualFullCost) * 100)
      : 0;

  return {
    ...raw,
    monthlyPriceRupees: mRegular,
    monthlyDiscountPriceRupees: mDisc,
    yearlyPriceRupees: yRegular,
    yearlyDiscountPriceRupees: yDisc,
    monthlyOrderLimit: Math.max(1, Math.round(Number(raw.monthlyOrderLimit) || 100)),
    enabled: raw.id === 'FREE' ? true : raw.enabled !== false,
    effectiveMonthlyPriceRupees,
    effectiveYearlyPriceRupees,
    monthlyDiscountPercent,
    yearlyDiscountPercent,
    annualSavingsVsMonthlyPercent
  };
}

const PLAN_KEYS = ['FREE', 'STARTER', 'GROWTH', 'ENTERPRISE'] as const;
type PlanKey = (typeof PLAN_KEYS)[number];

export function normalizeShopBillingOverrides(raw: unknown): ShopBillingOverrides | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as any;
  const out: ShopBillingOverrides = {};

  if (typeof input.notes === 'string' && input.notes.trim()) {
    out.notes = input.notes.trim().slice(0, 300);
  }

  const plansIn = input.plans && typeof input.plans === 'object' ? input.plans : null;
  if (plansIn) {
    const plans: NonNullable<ShopBillingOverrides['plans']> = {};
    for (const key of PLAN_KEYS) {
      const p = plansIn[key];
      if (!p || typeof p !== 'object') continue;
      const clean: ShopPlanPriceOverride = {};
      const money = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
      };
      const m = money(p.monthlyPriceRupees);
      if (m) clean.monthlyPriceRupees = m;
      const y = money(p.yearlyPriceRupees);
      if (y) clean.yearlyPriceRupees = y;
      const d = Number(p.discountPercent);
      if (Number.isFinite(d) && d > 0 && d <= 90) clean.discountPercent = Math.round(d * 100) / 100;
      if (typeof p.note === 'string' && p.note.trim()) clean.note = p.note.trim().slice(0, 200);
      if (p.expiresAt) {
        const dt = new Date(p.expiresAt);
        if (!Number.isNaN(dt.getTime())) clean.expiresAt = dt;
      }
      if (Object.keys(clean).length > 0) {
        clean.updatedAt = new Date();
        plans[key] = clean;
      }
    }
    if (Object.keys(plans).length > 0) out.plans = plans;
  }

  if (!out.plans && !out.notes) return null;
  const updated = input.updatedAt ? new Date(input.updatedAt) : new Date();
  out.updatedAt = Number.isNaN(updated.getTime()) ? new Date() : updated;
  if (typeof input.updatedBy === 'string') out.updatedBy = input.updatedBy.slice(0, 80);
  return out;
}

export function applyShopPlanPriceOverride(
  plan: PlanConfig,
  override?: ShopPlanPriceOverride | null,
  now = Date.now()
): PlanConfig {
  if (!override) return plan;
  const expiresAt = override.expiresAt ? new Date(override.expiresAt).getTime() : null;
  if (expiresAt !== null && expiresAt < now) return plan;

  const clampToCatalog = (value: unknown, max: number): number | undefined => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return Math.min(Math.max(1, Math.round(n)), Math.max(1, Math.round(max)));
  };
  const discountPct =
    typeof override.discountPercent === 'number' && override.discountPercent > 0
      ? Math.min(90, override.discountPercent)
      : 0;

  let monthlyFinal = plan.effectiveMonthlyPriceRupees;
  let yearlyFinal = plan.effectiveYearlyPriceRupees;

  const monthlyAbs = clampToCatalog(override.monthlyPriceRupees, plan.monthlyPriceRupees);
  if (monthlyAbs !== undefined) monthlyFinal = monthlyAbs;
  else if (discountPct > 0) monthlyFinal = Math.max(1, Math.round(plan.effectiveMonthlyPriceRupees * (1 - discountPct / 100)));

  const yearlyAbs = clampToCatalog(override.yearlyPriceRupees, plan.yearlyPriceRupees);
  if (yearlyAbs !== undefined) yearlyFinal = yearlyAbs;
  else if (discountPct > 0) yearlyFinal = Math.max(1, Math.round(plan.effectiveYearlyPriceRupees * (1 - discountPct / 100)));

  const pricing: PlanPricingConfig = {
    ...plan,
    monthlyDiscountPriceRupees: monthlyFinal < plan.monthlyPriceRupees ? monthlyFinal : null,
    yearlyDiscountPriceRupees: yearlyFinal < plan.yearlyPriceRupees ? yearlyFinal : null
  };
  return resolvePlanPricing(pricing);
}

export function buildEffectivePlanConfigs(
  plans: Record<string, PlanConfig>,
  overrides?: ShopBillingOverrides | null
): Record<string, PlanConfig> {
  const now = Date.now();
  const out: Record<string, PlanConfig> = {};
  for (const key of PLAN_KEYS) {
    const base = plans[key];
    if (!base) continue;
    out[key] = applyShopPlanPriceOverride(base, overrides?.plans?.[key], now);
  }
  return out;
}

function normalizeBillingPolicy(raw?: Partial<BillingPolicyConfig>): BillingPolicyConfig {
  const allowed: BillingCyclePolicy =
    raw?.allowedBillingCycles === 'yearly_only' || raw?.allowedBillingCycles === 'monthly_only'
      ? raw.allowedBillingCycles
      : 'both';
  let def: 'monthly' | 'yearly' = raw?.defaultBillingCycle === 'yearly' ? 'yearly' : 'monthly';
  if (allowed === 'yearly_only') def = 'yearly';
  if (allowed === 'monthly_only') def = 'monthly';
  return {
    allowedBillingCycles: allowed,
    defaultBillingCycle: def
  };
}

interface PlatformSubscriptionConfigResult {
  billingPolicy: BillingPolicyConfig;
  plans: Record<string, PlanConfig>;
  updatedAt: Date | null;
}

let platformSubscriptionConfigCache: { value: PlatformSubscriptionConfigResult; expiresAt: number } | null = null;
const PLATFORM_SUBSCRIPTION_CONFIG_CACHE_MS = Math.max(1000, Number(process.env.PLATFORM_CONFIG_CACHE_MS || 30000));

export function invalidatePlatformSubscriptionConfigCache(): void {
  platformSubscriptionConfigCache = null;
}

/**
 * Load platform-wide plan catalog & billing cycle policy from MongoDB (with safe defaults).
 */
export async function getPlatformSubscriptionConfig(db: Db): Promise<PlatformSubscriptionConfigResult> {
  const cached = platformSubscriptionConfigCache;
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const doc = await db.collection<PlatformSubscriptionConfig>('platform_settings').findOne({
    _id: 'subscription_config'
  });

  const billingPolicy = normalizeBillingPolicy(doc?.billingPolicy);
  const plans: Record<string, PlanConfig> = {};

  for (const key of ['FREE', 'STARTER', 'GROWTH', 'ENTERPRISE'] as const) {
    const base = VENDOR_PLANS[key];
    const override = doc?.plans?.[key];
    const merged: PlanPricingConfig = override
      ? {
          id: key,
          name: typeof override.name === 'string' && override.name.trim() ? override.name.trim().slice(0, 60) : base.name,
          monthlyPriceRupees: override.monthlyPriceRupees ?? base.monthlyPriceRupees,
          monthlyDiscountPriceRupees:
            override.monthlyDiscountPriceRupees === undefined
              ? base.monthlyDiscountPriceRupees
              : override.monthlyDiscountPriceRupees,
          yearlyPriceRupees: override.yearlyPriceRupees ?? base.yearlyPriceRupees,
          yearlyDiscountPriceRupees:
            override.yearlyDiscountPriceRupees === undefined
              ? base.yearlyDiscountPriceRupees
              : override.yearlyDiscountPriceRupees,
          monthlyOrderLimit: override.monthlyOrderLimit ?? base.monthlyOrderLimit,
          features: Array.isArray(override.features) && override.features.length > 0 ? override.features : base.features,
          popular: typeof override.popular === 'boolean' ? override.popular : base.popular,
          enabled: key === 'FREE' ? true : (typeof override.enabled === 'boolean' ? override.enabled : true)
        }
      : base;
    plans[key] = resolvePlanPricing(merged);
  }

  const result: PlatformSubscriptionConfigResult = {
    billingPolicy,
    plans,
    updatedAt: doc?.updatedAt || null
  };
  platformSubscriptionConfigCache = { value: result, expiresAt: Date.now() + PLATFORM_SUBSCRIPTION_CONFIG_CACHE_MS };
  return result;
}

/**
 * Get current year-month string, e.g. "2026-11"
 */
function getCurrentMonthStr(): string {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * Retrieve or initialize shop subscription with automated monthly order reset
 * and authoritative server-side order counting from MongoDB.
 */
export async function getShopSubscription(db: Db, shopId: ObjectId | string): Promise<{
  subscription: VendorSubscription;
  planConfig: PlanConfig;
  billingPolicy: BillingPolicyConfig;
  plans: Record<string, PlanConfig>;
  usagePercent: number;
  remainingOrders: number;
  daysRemaining: number;
  isNearLimit: boolean;
  isLimitReached: boolean;
  graceRemaining: number;
  canPrint: boolean;
  accessSuspended: boolean;
  totalBilledRupees: number;
  billingHistory: BillingHistoryEntry[];
}> {
  const sId = typeof shopId === 'string' ? new ObjectId(shopId) : shopId;
  const [shop, platformCfg] = await Promise.all([
    db.collection<ShopDocument>('shops').findOne({ _id: sId }),
    getPlatformSubscriptionConfig(db)
  ]);
  const billingOverrides = normalizeShopBillingOverrides(shop?.billingOverrides);
  const effectivePlans = buildEffectivePlanConfigs(platformCfg.plans, billingOverrides);

  const now = new Date();
  const currentMonthStr = getCurrentMonthStr();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0);

  let sub: VendorSubscription;

  if (!shop?.subscription) {
    const exp = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
    const freePlan = effectivePlans.FREE;
    sub = {
      plan: 'FREE',
      billingCycle: 'monthly',
      status: 'TRIAL',
      startDate: now,
      expiryDate: exp,
      monthlyOrderLimit: freePlan.monthlyOrderLimit,
      ordersThisMonth: 0,
      lastResetMonth: currentMonthStr,
      graceOrdersAllowed: 10,
      history: [
        {
          id: `trial_${now.getTime()}`,
          date: now,
          plan: 'FREE',
          planName: freePlan.name,
          billingCycle: 'monthly',
          amountRupees: 0,
          expiryDate: exp,
          validUntil: exp,
          status: 'TRIAL'
        }
      ]
    };

    await db.collection<ShopDocument>('shops').updateOne(
      { _id: sId },
      { $set: { subscription: sub, updatedAt: now } }
    );
  } else {
    sub = { ...shop.subscription };

    // Monthly rollover reset
    if (sub.lastResetMonth !== currentMonthStr) {
      sub.ordersThisMonth = 0;
      sub.lastResetMonth = currentMonthStr;

      await db.collection<ShopDocument>('shops').updateOne(
        { _id: sId },
        {
          $set: {
            'subscription.ordersThisMonth': 0,
            'subscription.lastResetMonth': currentMonthStr,
            updatedAt: now
          }
        }
      );
    }
  }

  const planConfig = effectivePlans[sub.plan] || effectivePlans.FREE;

  // Admin can pin a per-shop quota override; otherwise sync to the effective plan limit.
  const limitOverride = Number(sub.monthlyOrderLimitOverride);
  const hasLimitOverride = Number.isFinite(limitOverride) && limitOverride > 0;
  const effectiveLimit = hasLimitOverride
    ? Math.min(9999999, Math.round(limitOverride))
    : (planConfig.monthlyOrderLimit || sub.monthlyOrderLimit);
  sub.monthlyOrderLimit = effectiveLimit;

  // Count authoritative live server orders for this billing period / month
  // If shop upgraded inside this calendar month, count since upgrade timestamp
  const upgradeDate = sub.lastUpgradeDate ? new Date(sub.lastUpgradeDate) : null;
  const periodStart = upgradeDate && upgradeDate > monthStart ? upgradeDate : monthStart;

  const liveOrdersCount = await db.collection('orders').countDocuments({
    shopId: sId,
    createdAt: { $gte: periodStart },
    status: { $in: [...ACTIVE_ORDER_STATUSES] }
  });

  // Persist synced count on server if orders collection has records or drifted
  if (liveOrdersCount !== sub.ordersThisMonth && (liveOrdersCount > 0 || (sub.ordersThisMonth || 0) > 0)) {
    sub.ordersThisMonth = liveOrdersCount;
    await db.collection<ShopDocument>('shops').updateOne(
      { _id: sId },
      { $set: { 'subscription.ordersThisMonth': liveOrdersCount, 'subscription.monthlyOrderLimit': effectiveLimit } }
    );
  }

  const limit = effectiveLimit;
  const used = sub.ordersThisMonth || 0;
  const grace = sub.graceOrdersAllowed ?? 10;

  const usagePercent = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const remainingOrders = limit >= 999999 ? 999999 : Math.max(0, limit - used);
  const expMs = sub.expiryDate ? new Date(sub.expiryDate).getTime() : now.getTime();
  const daysRemaining = Math.max(0, Math.ceil((expMs - now.getTime()) / (24 * 60 * 60 * 1000)));
  const isNearLimit = limit < 999999 && used >= Math.floor(limit * 0.8) && used < limit;
  const isLimitReached = limit < 999999 && used >= limit;
  const graceRemaining = limit >= 999999 ? 999999 : Math.max(0, limit + grace - used);
  const accessSuspended = Boolean(shop?.subscriptionAccess?.suspended) || sub.status === 'SUSPENDED';
  const canPrint = !accessSuspended && (limit >= 999999 || used < limit + grace);

  const rawHistory: BillingHistoryEntry[] = (Array.isArray(sub.history) && sub.history.length > 0)
    ? [...sub.history].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
    : [{
        id: sub.lastPaymentTxnId || `init_${sub.plan.toLowerCase()}`,
        date: sub.lastUpgradeDate || sub.startDate || now,
        plan: sub.plan,
        planName: planConfig.name,
        billingCycle: sub.billingCycle || 'monthly',
        amountRupees: sub.plan === 'FREE' ? 0 : (sub.billingCycle === 'yearly' ? planConfig.effectiveYearlyPriceRupees : planConfig.effectiveMonthlyPriceRupees),
        expiryDate: sub.expiryDate,
        validUntil: sub.expiryDate,
        status: sub.status === 'TRIAL' ? 'TRIAL' : 'PAID',
        txnId: sub.lastPaymentTxnId
      }];

  // Normalize so every client field (`validUntil` & `expiryDate`) is populated consistently
  const billingHistory: BillingHistoryEntry[] = rawHistory.map((h) => ({
    ...h,
    expiryDate: h.expiryDate || h.validUntil,
    validUntil: h.validUntil || h.expiryDate
  }));

  const totalBilledRupees = billingHistory.reduce((sum, item) => sum + (Number(item.amountRupees) || 0), 0);

  return {
    subscription: sub,
    planConfig,
    billingPolicy: platformCfg.billingPolicy,
    plans: effectivePlans,
    usagePercent,
    remainingOrders,
    daysRemaining,
    isNearLimit,
    isLimitReached,
    graceRemaining,
    canPrint,
    accessSuspended,
    totalBilledRupees,
    billingHistory
  };
}

/**
 * Increment orders processed by shop this month
 */
export async function incrementShopOrderCount(db: Db, shopId: ObjectId | string): Promise<void> {
  const sId = typeof shopId === 'string' ? new ObjectId(shopId) : shopId;
  const currentMonthStr = getCurrentMonthStr();

  await db.collection<ShopDocument>('shops').updateOne(
    { _id: sId },
    {
      $inc: { 'subscription.ordersThisMonth': 1 },
      $set: { 'subscription.lastResetMonth': currentMonthStr, updatedAt: new Date() }
    }
  );
}

/**
 * Upgrade shop subscription upon verified payment (idempotent by paymentTxnId / checkoutOrderId)
 */
export async function upgradeShopSubscription(params: {
  db: Db;
  shopId: ObjectId | string;
  planId: 'STARTER' | 'GROWTH' | 'ENTERPRISE';
  billingCycle: 'monthly' | 'yearly';
  paymentTxnId: string;
  checkoutOrderId?: string;
  paidAmountRupees?: number;
}): Promise<VendorSubscription> {
  const { db, planId, billingCycle, paymentTxnId, checkoutOrderId, paidAmountRupees } = params;
  const sId = typeof params.shopId === 'string' ? new ObjectId(params.shopId) : params.shopId;

  const [platformCfg, shopDoc] = await Promise.all([
    getPlatformSubscriptionConfig(db),
    db.collection<ShopDocument>('shops').findOne({ _id: sId })
  ]);

  const billingOverrides = normalizeShopBillingOverrides(shopDoc?.billingOverrides);
  const effectivePlans = buildEffectivePlanConfigs(platformCfg.plans, billingOverrides);
  const plan = effectivePlans[planId];
  if (!plan || planId === ('FREE' as any)) {
    throw new Error(`Invalid plan ID: ${planId}`);
  }

  const existingHistory = Array.isArray(shopDoc?.subscription?.history) ? shopDoc!.subscription!.history! : [];

  // Idempotency guard: prevent duplicate billing history entries or repeated upgrades from webhook + redirect replay
  const alreadyRecorded = existingHistory.some((h) =>
    (paymentTxnId && (h.txnId === paymentTxnId || h.id === paymentTxnId)) ||
    (checkoutOrderId && h.checkoutOrderId === checkoutOrderId)
  );
  if (alreadyRecorded && shopDoc?.subscription) {
    return shopDoc.subscription;
  }

  const now = new Date();
  const durationDays = billingCycle === 'yearly' ? 365 : 30;
  const expiryDate = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);
  const currentMonthStr = getCurrentMonthStr();

  const serverPrice = billingCycle === 'yearly' ? plan.effectiveYearlyPriceRupees : plan.effectiveMonthlyPriceRupees;
  const priceRupees = typeof paidAmountRupees === 'number' && paidAmountRupees > 0 ? paidAmountRupees : serverPrice;

  const historyEntry: BillingHistoryEntry = {
    id: paymentTxnId || checkoutOrderId || `sub_${now.getTime()}`,
    date: now,
    plan: planId,
    planName: plan.name,
    billingCycle,
    amountRupees: priceRupees,
    expiryDate,
    validUntil: expiryDate,
    status: 'PAID',
    txnId: paymentTxnId,
    ...(checkoutOrderId ? { checkoutOrderId } : {})
  };

  const newSub: VendorSubscription = {
    plan: planId,
    billingCycle,
    status: 'ACTIVE',
    startDate: now,
    expiryDate,
    monthlyOrderLimit: plan.monthlyOrderLimit,
    ordersThisMonth: 0,
    lastResetMonth: currentMonthStr,
    graceOrdersAllowed: 25,
    lastUpgradeDate: now,
    lastPaymentTxnId: paymentTxnId,
    history: [historyEntry, ...existingHistory]
  };

  await db.collection<ShopDocument>('shops').updateOne(
    { _id: sId },
    {
      $set: {
        subscription: newSub,
        updatedAt: now
      }
    }
  );

  if (checkoutOrderId) {
    await db.collection('subscription_checkouts').updateOne(
      { orderId: checkoutOrderId },
      { $set: { status: 'COMPLETED', completedAt: now, paymentTxnId } }
    );
  }

  return newSub;
}

/**
 * Admin-granted subscription (no payment gateway). Records an ADMIN billing entry.
 */
export async function grantShopSubscription(params: {
  db: Db;
  shopId: ObjectId | string;
  planId: 'STARTER' | 'GROWTH' | 'ENTERPRISE';
  billingCycle: 'monthly' | 'yearly';
  amountRupees?: number;
  expiresInDays?: number;
  adminNote?: string;
  grantedBy?: string;
}): Promise<VendorSubscription> {
  const { db, planId, billingCycle, amountRupees, expiresInDays, adminNote, grantedBy } = params;
  const sId = typeof params.shopId === 'string' ? new ObjectId(params.shopId) : params.shopId;

  const [platformCfg, shopDoc] = await Promise.all([
    getPlatformSubscriptionConfig(db),
    db.collection<ShopDocument>('shops').findOne({ _id: sId })
  ]);
  if (!shopDoc) throw new Error('Shop not found');

  const billingOverrides = normalizeShopBillingOverrides(shopDoc.billingOverrides);
  const effectivePlans = buildEffectivePlanConfigs(platformCfg.plans, billingOverrides);
  const plan = effectivePlans[planId];
  if (!plan || planId === ('FREE' as any)) {
    throw new Error(`Invalid plan ID: ${planId}`);
  }

  const now = new Date();
  const durationDays = Number.isFinite(Number(expiresInDays)) && Number(expiresInDays) > 0
    ? Math.round(Number(expiresInDays))
    : (billingCycle === 'yearly' ? 365 : 30);
  const expiryDate = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);
  const currentMonthStr = getCurrentMonthStr();
  const existingHistory = Array.isArray(shopDoc.subscription?.history) ? shopDoc.subscription!.history! : [];
  const serverPrice = billingCycle === 'yearly' ? plan.effectiveYearlyPriceRupees : plan.effectiveMonthlyPriceRupees;
  const priceRupees = typeof amountRupees === 'number' && amountRupees >= 0 ? Math.round(amountRupees) : serverPrice;
  const txnId = `admin_grant_${now.getTime()}`;

  const historyEntry: BillingHistoryEntry = {
    id: txnId,
    date: now,
    plan: planId,
    planName: plan.name,
    billingCycle,
    amountRupees: priceRupees,
    expiryDate,
    validUntil: expiryDate,
    status: 'ADMIN',
    txnId,
    note: adminNote || (grantedBy ? `Granted by ${grantedBy}` : 'Admin granted subscription')
  };

  const newSub: VendorSubscription = {
    plan: planId,
    billingCycle,
    status: 'ACTIVE',
    startDate: now,
    expiryDate,
    monthlyOrderLimit: plan.monthlyOrderLimit,
    ordersThisMonth: 0,
    lastResetMonth: currentMonthStr,
    graceOrdersAllowed: 25,
    lastUpgradeDate: now,
    lastPaymentTxnId: txnId,
    adminNote: adminNote || undefined,
    history: [historyEntry, ...existingHistory]
  };

  await db.collection<ShopDocument>('shops').updateOne(
    { _id: sId },
    {
      $set: {
        subscription: newSub,
        'subscriptionAccess.suspended': false,
        updatedAt: now
      },
      $unset: { 'subscriptionAccess.reason': '' }
    }
  );

  return newSub;
}
