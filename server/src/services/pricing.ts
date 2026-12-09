export interface PrintPricingOptions {
  pageCount: number;
  copies: number;
  colorMode: 'monochrome' | 'color';
  duplexMode: 'simplex' | 'duplexlong';
  pagesPerSheet?: number;
}

export interface ShopPricingConfig {
  bwPerPagePaise: number;
  colorPerPagePaise: number;
  duplexDiscountPaise: number;
}

export interface PricingBreakdown {
  amountPaise: number;
  platformFeePaise: number;
  vendorSharePaise: number;
  currency: 'INR';
}

export function normalizePagesPerSheet(value: unknown): 1 | 2 | 4 {
  const n = Math.floor(Number(value) || 1);
  return n === 2 || n === 4 ? n : 1;
}

export function calculateLaidOutPages(pageCount: number, pagesPerSheet: number = 1): number {
  const pages = Math.max(1, Math.floor(pageCount) || 1);
  return Math.max(1, Math.ceil(pages / normalizePagesPerSheet(pagesPerSheet)));
}

export function calculateGrossPrintPaise(
  options: PrintPricingOptions,
  shopPricing: ShopPricingConfig
): number {
  const pageCount = Math.max(1, Math.floor(options.pageCount) || 1);
  const copies = Math.max(1, Math.floor(options.copies) || 1);
  const baseRate = options.colorMode === 'color'
    ? shopPricing.colorPerPagePaise
    : shopPricing.bwPerPagePaise;

  const laidOutPages = calculateLaidOutPages(pageCount, options.pagesPerSheet || 1);
  const discountedSides = options.duplexMode === 'duplexlong'
    ? Math.floor(laidOutPages / 2)
    : 0;

  const grossPerCopyPaise = Math.max(
    0,
    Math.round(pageCount * baseRate) - Math.round(discountedSides * shopPricing.duplexDiscountPaise)
  );

  return grossPerCopyPaise * copies;
}

export function calculateOrderPrice(
  options: PrintPricingOptions,
  shopPricing: ShopPricingConfig,
  platformFeePercent: number = 0
): PricingBreakdown {
  const grossPaise = calculateGrossPrintPaise(options, shopPricing);
  const platformFeePaise = Math.round((grossPaise * platformFeePercent) / 100);
  const vendorSharePaise = grossPaise - platformFeePaise;

  return {
    amountPaise: grossPaise,
    platformFeePaise,
    vendorSharePaise,
    currency: 'INR'
  };
}
