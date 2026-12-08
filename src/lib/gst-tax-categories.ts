/** Canonical GST rate and supply-treatment catalogue shared by APIs, item master and reports. */
export const GST_RATE_OPTIONS = [0, 3, 5, 18, 40] as const;
export const GST_LEGACY_RATES = [12, 28] as const; // historical documents/items only; not offered for new selection
export const GST_TAX_CATEGORIES = [
  { code:'TAXABLE', label:'GST Sale Tax Paid', treatment:'taxable', direction:'outward', rateRequired:true, rateOptions:GST_RATE_OPTIONS },
  { code:'TAX_FREE', label:'GST Sale Tax Free', treatment:'tax_free', direction:'outward', rateRequired:false, fixedRate:0 },
  { code:'EXEMPT', label:'GST Sale Exempt', treatment:'exempt', direction:'outward', rateRequired:false, fixedRate:0 },
  { code:'NIL_RATED', label:'GST Sale - Nil Rated', treatment:'nil_rated', direction:'outward', rateRequired:false, fixedRate:0 },
  { code:'DEEMED_EXPORT', label:'GST - Deemed Export', treatment:'deemed_export', direction:'outward', rateRequired:true, rateOptions:GST_RATE_OPTIONS },
  { code:'EXPORT_ZERO_RATED', label:'GST - Export (Zero Rated)', treatment:'export', direction:'outward', rateRequired:false, fixedRate:0 },
  { code:'SEZ_ZERO_RATED', label:'GST - Sale SEZ (Zero Rated)', treatment:'sez_without_payment', direction:'outward', rateRequired:false, fixedRate:0 },
  { code:'SEZ_ZERO_RATED_WITH_PAYMENT', label:'GST - Sale SEZ (Zero Rated with IGST)', treatment:'sez_with_payment', direction:'outward', rateRequired:true, rateOptions:GST_RATE_OPTIONS },
  { code:'UNREGISTERED_CUSTOMER', label:'GST Sale - Unregistered Dealer', treatment:'taxable', direction:'outward', rateRequired:true, rateOptions:GST_RATE_OPTIONS },
  { code:'STOCK_TRANSFER', label:'GST - Stock Transfer Out', treatment:'stock_transfer', direction:'outward', rateRequired:false, fixedRate:0 },
  { code:'NON_GST', label:'Non-GST Supply', treatment:'non_gst', direction:'outward', rateRequired:false, fixedRate:0 },
] as const;
export type GstTaxCategoryCode = typeof GST_TAX_CATEGORIES[number]['code'];
export function isGstTaxCategoryCode(v: unknown): v is GstTaxCategoryCode { return GST_TAX_CATEGORIES.some(x=>x.code===v); }
export function normalizeGstRate(v: unknown, allowLegacy=false): number | null {
 const n=Number(String(v ?? 0).replace('%','').trim());
 return Number.isFinite(n) && (GST_RATE_OPTIONS as readonly number[]).includes(n) || (allowLegacy && (GST_LEGACY_RATES as readonly number[]).includes(n)) ? n : null;
}
