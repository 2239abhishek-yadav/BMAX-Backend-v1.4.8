/** Pure GST amount classification helpers used by return summaries. */
export type GstAmountBucket = 'taxable' | 'zeroRated' | 'exemptNil' | 'nonGst' | 'reverseCharge' | 'unclassified';

export interface GstAmountInput {
  documentType: string;
  subtotal?: number | string | null;
  discountAmount?: number | string | null;
  taxAmount?: number | string | null;
  stateOfSupply?: string | null;
  gstPlaceOfSupply?: string | null;
  supplierState?: string | null;
  gstSupplyTreatment?: string | null;
  gstReverseCharge?: number | boolean | null;
}

export interface GstAmounts {
  taxableValue: number;
  igst: number;
  cgst: number;
  sgst: number;
  totalTax: number;
  totalValue: number;
}

const round2 = (value: number) => Math.round((Number.isFinite(value) ? value : 0) * 100) / 100;
const n = (value: unknown) => Number(value || 0);

export function gstBucket(row: GstAmountInput): GstAmountBucket {
  if (row.gstReverseCharge === true || Number(row.gstReverseCharge || 0) === 1 || row.gstSupplyTreatment === 'reverse_charge') return 'reverseCharge';
  switch (row.gstSupplyTreatment) {
    case 'zero_rated': case 'export': case 'sez_with_payment': case 'sez_without_payment': return 'zeroRated';
    case 'exempt': case 'nil_rated': return 'exemptNil';
    case 'non_gst': return 'nonGst';
    case 'taxable': return 'taxable';
    // Existing documents pre-date explicit treatment. Keep their historical
    // taxable treatment in totals, but expose them as unclassified for review.
    default: return 'unclassified';
  }
}

export function calculateGstAmounts(row: GstAmountInput, supplierState?: string | null): GstAmounts {
  const sign = row.documentType === 'sale_return' || row.documentType === 'purchase_return' ? -1 : 1;
  const taxableValue = (n(row.subtotal) - n(row.discountAmount)) * sign;
  const tax = n(row.taxAmount) * sign;
  const place = String(row.gstPlaceOfSupply || row.stateOfSupply || '').trim().toLowerCase();
  const supplier = String(supplierState || row.supplierState || '').trim().toLowerCase();
  const interstate = !!place && !!supplier && place !== supplier;
  const igst = interstate ? tax : 0;
  const cgst = interstate ? 0 : tax / 2;
  const sgst = interstate ? 0 : tax / 2;
  return {
    taxableValue: round2(taxableValue), igst: round2(igst), cgst: round2(cgst), sgst: round2(sgst),
    totalTax: round2(tax), totalValue: round2(taxableValue + tax),
  };
}

export function emptyGstAmounts(): GstAmounts {
  return { taxableValue: 0, igst: 0, cgst: 0, sgst: 0, totalTax: 0, totalValue: 0 };
}

export function addGstAmounts(target: GstAmounts, value: GstAmounts): GstAmounts {
  target.taxableValue = round2(target.taxableValue + value.taxableValue);
  target.igst = round2(target.igst + value.igst);
  target.cgst = round2(target.cgst + value.cgst);
  target.sgst = round2(target.sgst + value.sgst);
  target.totalTax = round2(target.totalTax + value.totalTax);
  target.totalValue = round2(target.totalValue + value.totalValue);
  return target;
}


export interface GstItcAdjustmentHeads { igst: number; cgst: number; sgst: number; cess: number; }
export interface GstItcAdjustmentResult {
  adjusted: GstItcAdjustmentHeads;
  excessReversal: GstItcAdjustmentHeads;
}

/** Apply recorded reversals and reclaims to book ITC without creating negative credit balances. */
export function applyGstItcAdjustments(
  available: GstItcAdjustmentHeads,
  reversals: GstItcAdjustmentHeads,
  reclaims: GstItcAdjustmentHeads
): GstItcAdjustmentResult {
  const adjusted = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  const excessReversal = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  for (const head of ['igst', 'cgst', 'sgst', 'cess'] as const) {
    const base = round2(Math.max(0, n(available[head])));
    const reversal = round2(Math.max(0, n(reversals[head])));
    const reclaim = round2(Math.max(0, n(reclaims[head])));
    adjusted[head] = round2(Math.max(0, base - reversal + reclaim));
    excessReversal[head] = round2(Math.max(0, reversal - base - reclaim));
  }
  return { adjusted, excessReversal };
}

export interface GstTaxHeads { igst: number; cgst: number; sgst: number; }
export interface GstItcUtilisationResult {
  liability: GstTaxHeads;
  unutilisedCredit: GstTaxHeads;
  utilisation: { igst: { igst: number; cgst: number; sgst: number }; cgst: { cgst: number; igst: number }; sgst: { sgst: number; igst: number } };
}

/**
 * Applies the Rule 88A / Sections 49A-49B working order to available ITC.
 * IGST credit is exhausted first; CGST and SGST credits cannot cross-use each other.
 */
export function utiliseGstItc(liabilityInput: GstTaxHeads, creditInput: GstTaxHeads): GstItcUtilisationResult {
  const liability: GstTaxHeads = { igst: round2(Math.max(0, liabilityInput.igst)), cgst: round2(Math.max(0, liabilityInput.cgst)), sgst: round2(Math.max(0, liabilityInput.sgst)) };
  const unutilisedCredit: GstTaxHeads = { igst: round2(Math.max(0, creditInput.igst)), cgst: round2(Math.max(0, creditInput.cgst)), sgst: round2(Math.max(0, creditInput.sgst)) };
  const utilisation = { igst: { igst: 0, cgst: 0, sgst: 0 }, cgst: { cgst: 0, igst: 0 }, sgst: { sgst: 0, igst: 0 } };
  const use = (creditHead: keyof GstTaxHeads, liabilityHead: keyof GstTaxHeads, slot: string) => {
    const amount = round2(Math.min(unutilisedCredit[creditHead], liability[liabilityHead]));
    unutilisedCredit[creditHead] = round2(unutilisedCredit[creditHead] - amount);
    liability[liabilityHead] = round2(liability[liabilityHead] - amount);
    (utilisation as any)[creditHead][slot] = amount;
  };
  use('igst','igst','igst'); use('igst','cgst','cgst'); use('igst','sgst','sgst');
  use('cgst','cgst','cgst'); use('cgst','igst','igst');
  use('sgst','sgst','sgst'); use('sgst','igst','igst');
  return { liability, unutilisedCredit, utilisation };
}


export interface GstRule42Input {
  commonCreditAfterExclusiveAttribution: GstItcAdjustmentHeads;
  exemptTurnover: number;
  totalTurnover: number;
  nonBusinessUsePercent?: number;
}
export interface GstRule42Result {
  commonCredit: GstItcAdjustmentHeads;
  nonBusinessReversal: GstItcAdjustmentHeads;
  exemptSupplyReversal: GstItcAdjustmentHeads;
  eligibleCommonCredit: GstItcAdjustmentHeads;
  exemptTurnoverRatio: number;
  requiresReview: boolean;
}
/** Rule 42 working calculator. It requires user-classified common credit and turnover inputs. */
export function calculateGstRule42(input: GstRule42Input): GstRule42Result {
  const total = Math.max(0, n(input.totalTurnover));
  const exempt = Math.max(0, n(input.exemptTurnover));
  const ratio = total > 0 ? Math.min(1, exempt / total) : 0;
  const percent = Math.min(100, Math.max(0, n(input.nonBusinessUsePercent ?? 0))) / 100;
  const common = { ...input.commonCreditAfterExclusiveAttribution };
  const nonBusinessReversal = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  const exemptSupplyReversal = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  const eligibleCommonCredit = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  for (const head of ['igst','cgst','sgst','cess'] as const) {
    const amount = Math.max(0, n(common[head]));
    nonBusinessReversal[head] = round2(amount * percent);
    const afterNonBusiness = Math.max(0, amount - nonBusinessReversal[head]);
    exemptSupplyReversal[head] = round2(afterNonBusiness * ratio);
    eligibleCommonCredit[head] = round2(Math.max(0, afterNonBusiness - exemptSupplyReversal[head]));
  }
  return { commonCredit: common, nonBusinessReversal, exemptSupplyReversal, eligibleCommonCredit,
    exemptTurnoverRatio: round2(ratio), requiresReview: total <= 0 || exempt > total };
}

export interface GstRule43Input { commonCapitalGoodsItc: GstItcAdjustmentHeads; exemptTurnover: number; totalTurnover: number; usefulLifeMonths?: number; }
export interface GstRule43Result { monthlyCommonCredit: GstItcAdjustmentHeads; exemptReversal: GstItcAdjustmentHeads; eligibleMonthlyCredit: GstItcAdjustmentHeads; exemptTurnoverRatio: number; usefulLifeMonths: number; requiresReview: boolean; }
/** Rule 43 working calculator for common capital goods; default useful life is 60 months. */
export function calculateGstRule43(input: GstRule43Input): GstRule43Result {
  const usefulLifeMonths = Math.max(1, Math.floor(n(input.usefulLifeMonths || 60)));
  const total = Math.max(0, n(input.totalTurnover)); const exempt = Math.max(0, n(input.exemptTurnover));
  const ratio = total > 0 ? Math.min(1, exempt / total) : 0;
  const monthlyCommonCredit = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  const exemptReversal = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  const eligibleMonthlyCredit = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  for (const head of ['igst','cgst','sgst','cess'] as const) {
    monthlyCommonCredit[head] = round2(Math.max(0, n(input.commonCapitalGoodsItc[head])) / usefulLifeMonths);
    exemptReversal[head] = round2(monthlyCommonCredit[head] * ratio);
    eligibleMonthlyCredit[head] = round2(Math.max(0, monthlyCommonCredit[head] - exemptReversal[head]));
  }
  return { monthlyCommonCredit, exemptReversal, eligibleMonthlyCredit, exemptTurnoverRatio: round2(ratio), usefulLifeMonths, requiresReview: total <= 0 || exempt > total };
}
