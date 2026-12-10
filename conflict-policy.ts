/** Phase 7 entity-aware conflict policy. Transaction and stock ledgers are never last-write-wins. */
export type ConflictPolicy = 'IMMUTABLE_TRANSACTION' | 'IMMUTABLE_STOCK_MOVEMENT' | 'STOCK_BALANCE_GUARDED' | 'VERSIONED_MASTER' | 'SAFE_REPLACE';

const IMMUTABLE_TRANSACTIONS = new Set([
  'documents','document_items','document_audit_logs','counter_sales','counter_sale_items',
  'payments','payment_allocations','bank_transactions','expenses','stock_transfers','stock_transfer_items',
  'manufacturing_entries','manufacturing_entry_items','manufacturing_entry_byproducts','manufacturing_movements',
  'crm_loyalty_ledger','payroll_runs','payroll_items'
]);
const IMMUTABLE_STOCK_MOVEMENTS = new Set([
  'manufacturing_movements','stock_transfer_items','physical_stock_items'
]);
const STOCK_BALANCES = new Set(['inventory_stock','inventory_batch_stock']);
const MASTER_DATA = new Set(['items','parties','categories','units','item_companies','groups','godowns','bank_accounts','employees','firm_settings','series','gst_registrations']);

export function conflictPolicyFor(tableName: string): ConflictPolicy {
  if (IMMUTABLE_STOCK_MOVEMENTS.has(tableName)) return 'IMMUTABLE_STOCK_MOVEMENT';
  if (STOCK_BALANCES.has(tableName)) return 'STOCK_BALANCE_GUARDED';
  if (IMMUTABLE_TRANSACTIONS.has(tableName)) return 'IMMUTABLE_TRANSACTION';
  if (MASTER_DATA.has(tableName)) return 'VERSIONED_MASTER';
  return 'SAFE_REPLACE';
}

export function isAppendOnlyEntity(tableName: string): boolean {
  const policy = conflictPolicyFor(tableName);
  return policy === 'IMMUTABLE_TRANSACTION' || policy === 'IMMUTABLE_STOCK_MOVEMENT';
}

export function conflictReason(input: {
  tableName: string; operation: string; existingRecord: boolean; samePayload: boolean;
  concurrentLocalEdit: boolean; remoteIsOlder: boolean; existingChangeFromOtherDevice: boolean;
}): string | null {
  const policy = conflictPolicyFor(input.tableName);
  if (input.samePayload) return null;
  if (policy === 'IMMUTABLE_STOCK_MOVEMENT') {
    if (input.operation !== 'CREATE') return 'IMMUTABLE_STOCK_MOVEMENT_MUTATION';
    if (input.existingRecord) return 'STOCK_MOVEMENT_ID_COLLISION';
    return null;
  }
  if (policy === 'IMMUTABLE_TRANSACTION') {
    if (input.operation !== 'CREATE' || input.existingRecord || input.existingChangeFromOtherDevice)
      return 'IMMUTABLE_TRANSACTION_COLLISION';
    return null;
  }
  if (policy === 'STOCK_BALANCE_GUARDED' && input.existingRecord) return 'STOCK_BALANCE_REQUIRES_MOVEMENT_REPLAY';
  if (policy === 'VERSIONED_MASTER' && (input.concurrentLocalEdit || input.remoteIsOlder)) return 'MASTER_VERSION_CONFLICT';
  if (input.concurrentLocalEdit || input.remoteIsOlder) return 'CONCURRENT_UPDATE';
  return null;
}
