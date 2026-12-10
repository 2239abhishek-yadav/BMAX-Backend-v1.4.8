/**
 * GST transaction classification primitives.
 *
 * This module deliberately does not infer exempt / nil-rated / non-GST,
 * export or SEZ treatment from a zero tax amount. Those treatments require
 * explicit transaction evidence and must be supplied by the caller.
 */
export type GstSupplyTreatment =
  | 'taxable'
  | 'zero_rated'
  | 'exempt'
  | 'nil_rated'
  | 'non_gst'
  | 'reverse_charge'
  | 'export'
  | 'sez_with_payment'
  | 'sez_without_payment'
  | 'deemed_export'
  | 'tax_free'
  | 'stock_transfer';

export type GstDirection = 'outward' | 'inward' | 'not_a_supply';
export type GstRecipientClass = 'registered' | 'unregistered' | 'not_applicable';
export type GstPlaceOfSupply = 'inter_state' | 'intra_state' | 'unknown';

export interface GstClassificationInput {
  documentType: string;
  partyGstin?: string | null;
  stateOfSupply?: string | null;
  supplierState?: string | null;
  taxRate?: number | null;
  hsnCode?: string | null;
  /** Explicit classification from transaction metadata; never inferred from tax amount. */
  supplyTreatment?: GstSupplyTreatment | null;
  /** Set only when the transaction's reverse-charge evidence is explicitly recorded. */
  reverseCharge?: boolean;
  /** Set when required supporting details have been reviewed and confirmed. */
  classificationReviewed?: boolean;
}

export interface GstClassification {
  direction: GstDirection;
  recipient: GstRecipientClass;
  placeOfSupply: GstPlaceOfSupply;
  treatment: GstSupplyTreatment | 'unclassified';
  isCreditOrDebitAdjustment: boolean;
  isReturn: boolean;
  requiresReview: boolean;
  reviewReasons: string[];
}

const OUTWARD = new Set(['sale_invoice', 'sale_return']);
const INWARD = new Set(['purchase_invoice', 'purchase_return', 'expense']);
const ADJUSTMENTS = new Set(['sale_return', 'purchase_return']);
const VALID_TREATMENTS = new Set<GstSupplyTreatment>([
  'taxable', 'zero_rated', 'exempt', 'nil_rated', 'non_gst',
  'reverse_charge', 'export', 'sez_with_payment', 'sez_without_payment', 'deemed_export', 'tax_free', 'stock_transfer',
]);

function normalized(value?: string | null): string {
  return String(value || '').trim().toLowerCase();
}

export function classifyGstTransaction(input: GstClassificationInput): GstClassification {
  const type = normalized(input.documentType);
  const direction: GstDirection = OUTWARD.has(type)
    ? 'outward'
    : INWARD.has(type)
      ? 'inward'
      : 'not_a_supply';
  const recipient: GstRecipientClass = direction === 'not_a_supply'
    ? 'not_applicable'
    : normalized(input.partyGstin)
      ? 'registered'
      : 'unregistered';
  const supplyState = normalized(input.stateOfSupply);
  const supplierState = normalized(input.supplierState);
  const placeOfSupply: GstPlaceOfSupply = !supplyState || !supplierState
    ? 'unknown'
    : supplyState === supplierState ? 'intra_state' : 'inter_state';

  const explicitTreatment = input.supplyTreatment && VALID_TREATMENTS.has(input.supplyTreatment)
    ? input.supplyTreatment
    : null;
  const treatment: GstClassification['treatment'] = input.reverseCharge
    ? 'reverse_charge'
    : explicitTreatment || 'unclassified';

  const reviewReasons: string[] = [];
  if (direction === 'not_a_supply') reviewReasons.push('Document type is not classified as a GST supply.');
  if (direction !== 'not_a_supply' && placeOfSupply === 'unknown') reviewReasons.push('Place of supply or supplier state is missing.');
  if (direction !== 'not_a_supply' && !normalized(input.hsnCode)) reviewReasons.push('HSN/SAC is missing.');
  if (direction !== 'not_a_supply' && treatment === 'unclassified') reviewReasons.push('Supply treatment is not explicitly classified.');
  if (direction !== 'not_a_supply' && Number(input.taxRate || 0) === 0 && !explicitTreatment && !input.reverseCharge) {
    reviewReasons.push('Zero tax rate cannot identify nil-rated, exempt, non-GST or zero-rated supply by itself.');
  }
  if ((treatment === 'export' || treatment === 'sez_without_payment') && !input.classificationReviewed) {
    reviewReasons.push('Export/SEZ without payment requires supporting-document review (LUT/Bond and transaction evidence).');
  }
  if (treatment === 'sez_with_payment' && !input.classificationReviewed) {
    reviewReasons.push('SEZ with payment requires recipient and supply evidence review.');
  }

  return {
    direction,
    recipient,
    placeOfSupply,
    treatment,
    isCreditOrDebitAdjustment: ADJUSTMENTS.has(type),
    isReturn: type === 'sale_return' || type === 'purchase_return',
    requiresReview: reviewReasons.length > 0,
    reviewReasons,
  };
}

export function isGstSupplyTreatment(value: unknown): value is GstSupplyTreatment {
  return typeof value === 'string' && VALID_TREATMENTS.has(value as GstSupplyTreatment);
}
