/**
 * Legacy BizzPro tables that store tenant relationships without declaring a
 * SQLite FOREIGN KEY. Keep this list deliberately explicit: it is used only
 * by backup/restore to retain, prune, clear and remap known business links.
 */
export const BACKUP_IMPLICIT_RELATIONS: Readonly<Record<string, string>> = Object.freeze({
  itemId: 'items',
  documentId: 'documents',
  partyId: 'parties',
  unitId: 'units',
  secondaryUnitId: 'units',
  priceUnitId: 'units',
  defaultUnitId: 'units',
  categoryId: 'categories',
  groupId: 'groups',
  companyId: 'item_companies',
  batchId: 'inventory_batches',
  godownId: 'godowns',
  warehouseId: 'godowns',
  bankId: 'bank_accounts',
  accountId: 'accounts',
  payrollRunId: 'payroll_runs',
  employeeId: 'employees',
});
