import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../lib/db';
import { assertItemQuantityPrecision } from '../lib/quantityPolicy';
import { getVisibilitySettings, getModuleSettings } from '../lib/moduleSettings';
import * as XLSX from 'xlsx';

import { isGstTaxCategoryCode, normalizeGstRate } from '../lib/gst-tax-categories';

const router = Router();
const normalizeCustomRates = (value:any) => {
  let parsed:any = value;
  if (typeof value === 'string') { try { parsed = JSON.parse(value || '{}'); } catch { parsed = {}; } }
  const out:Record<string,number> = {};
  for (const key of ['A','B','C','D','E','F','G','H']) { const n=Number(parsed?.[key]); if (Number.isFinite(n) && n >= 0) out[key]=n; }
  return JSON.stringify(out);
};
const uploadRoot = process.env.UPLOADS_DIR || path.join(process.env.DB_PATH || path.join(process.cwd(), 'data'), 'uploads');
const itemImageDir = path.join(uploadRoot, 'items');
if (!fs.existsSync(itemImageDir)) fs.mkdirSync(itemImageDir, { recursive: true });
const imageStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, itemImageDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.jpg';
    cb(null, `${uuidv4()}${ext}`);
  },
});
const imageUpload = multer({
  storage: imageStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|png|webp|gif|avif)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPG, PNG, WEBP, GIF or AVIF images are allowed'));
  },
});


// GET item master Excel export — exports the active firm's current item master, including item-level MRP.
router.get('/export/excel', (req: Request, res: Response) => {
  try {
    const firmId = String(req.query.firmId || '').trim();
    if (!firmId) return res.status(400).json({ error: 'firmId required' });
    const search = String(req.query.search || '').trim();
    const companyId = String(req.query.companyId || '').trim();
    const categoryId = String(req.query.categoryId || '').trim();
    let q = `SELECT i.itemCode AS [Item Code], i.accessionCode AS [Accession Number], i.barcode AS [Barcode], i.name AS [Item Name],
      u.shortName AS [Unit 1], su.shortName AS [Unit 2], i.conversionFactor AS [Unit Conversion],
      i.hsnCode AS [HSN Code], i.taxRate AS [GST Rate (%)], i.gstTaxCategory AS [GST Tax Category], i.mrp AS [MRP], i.salePrice AS [Selling Rate],
      i.saleDiscount AS [Discount %], i.discount1 AS [Discount 1 %], i.volumeDiscount AS [Volume Discount %],
      i.purchasePrice AS [Purchase Rate], CASE WHEN i.purchasePriceTaxInclusive=1 THEN 'YES' ELSE 'NO' END AS [Purchase Tax Inclusive (YES/NO)],
      CASE WHEN i.salePriceTaxInclusive=1 THEN 'YES' ELSE 'NO' END AS [Sale Tax Inclusive (YES/NO)],
      i.type AS [Type (PRODUCT/SERVICE)], c.name AS [Category Name], i.minStockLevel AS [Min Stock Level],
      i.openingStock AS [Opening Stock], i.location AS [Storage Location], i.packing AS [Packing],
      i.batchNumber AS [Batch Number], i.mfgDate AS [MFG Date], i.expiryDate AS [Expiry Date], i.description AS [Description]
      FROM items i LEFT JOIN units u ON u.id=i.unitId LEFT JOIN units su ON su.id=i.secondaryUnitId
      LEFT JOIN categories c ON c.id=i.categoryId
      WHERE i.firmId=? AND i.isActive=1`;
    const params: any[] = [firmId];
    if (companyId) { q += ' AND i.companyId=?'; params.push(companyId); }
    if (categoryId) { q += ' AND i.categoryId=?'; params.push(categoryId); }
    if (search) { q += ' AND (i.name LIKE ? OR i.itemCode LIKE ? OR i.barcode LIKE ? OR i.sku LIKE ?)'; const term=`%${search}%`; params.push(term,term,term,term); }
    q += ' ORDER BY i.name COLLATE NOCASE ASC';
    const rows = db.prepare(q).all(...params) as any[];
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows, { skipHeader: false });
    ws['!cols'] = Object.keys(rows[0] || {
      'Item Code':'','Accession Number':'','Barcode':'','Item Name':'','Unit 1':'','Unit 2':'','Unit Conversion':'','HSN Code':'','GST Rate (%)':'','GST Tax Category':'','MRP':'','Selling Rate':'','Discount %':'','Discount 1 %':'','Volume Discount %':'','Purchase Rate':'','Purchase Tax Inclusive (YES/NO)':'','Sale Tax Inclusive (YES/NO)':'','Type (PRODUCT/SERVICE)':'','Category Name':'','Min Stock Level':'','Opening Stock':'','Storage Location':'','Packing':'','Batch Number':'','MFG Date':'','Expiry Date':'','Description':''
    }).map((h:string)=>({wch:Math.max(16,Math.min(34,h.length+4))}));
    XLSX.utils.book_append_sheet(wb, ws, 'Items');
    const info = XLSX.utils.aoa_to_sheet([
      ['BizzPro — Item Master Export'],
      [''],
      ['This export contains the current active item master for the selected firm.'],
      ['MRP is the item-level MRP. Batch-level MRP, when configured, remains stored separately and has priority during batch billing.'],
      ['The file can be edited and re-imported using the BizzPro Items Import Template.']
    ]);
    info['!cols']=[{wch:120}];
    XLSX.utils.book_append_sheet(wb, info, 'Instructions');
    const buf = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="bmax_item_master_export.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (err:any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); }
});

// GET all items
router.get('/', (req: Request, res: Response) => {
  try {
    const { firmId, type, categoryId, companyId, search, active } = req.query;
    if (!firmId) return res.status(400).json({ error: 'firmId required' });

    // Keep the legacy unpaginated response for existing selectors and integrations.
    // Item Master explicitly opts into pagination so a large catalog never creates
    // tens of thousands of DOM rows or a huge IPC/JSON response in one request.
    const paginated = req.query.page !== undefined || req.query.limit !== undefined;
    const page = paginated ? Math.max(1, Math.floor(Number(req.query.page) || 1)) : 1;
    const limit = paginated ? Math.min(200, Math.max(25, Math.floor(Number(req.query.limit) || 100))) : 0;
    const offset = paginated ? (page - 1) * limit : 0;
    const stockStatus = String(req.query.stockStatus || '').trim();

    let where = ' WHERE i.firmId = ?';
    let params: any[] = [firmId];
    if (type) { where += ' AND i.type = ?'; params.push(type); }
    const categoryIdsRaw = String(req.query.categoryIds || '').trim();
    const categoryIds = categoryIdsRaw ? [...new Set(categoryIdsRaw.split(',').map((v:string)=>v.trim()).filter(Boolean))].slice(0,100) : [];
    if (categoryIds.length) { where += ` AND i.categoryId IN (${categoryIds.map(()=>'?').join(',')})`; params.push(...categoryIds); }
    else if (categoryId) { where += ' AND i.categoryId = ?'; params.push(categoryId); }
    if (companyId) { where += ' AND i.companyId = ?'; params.push(companyId); }
    // Soft-deleted items must disappear from every normal selector/list by default.
    // Explicit active=false is reserved for inactive-item views; active=all is an audited admin opt-in.
    if (active === 'all') { /* intentionally include both active and inactive rows */ }
    else { where += ' AND COALESCE(i.isActive,1) = ?'; params.push(active === 'false' ? 0 : 1); }
    const searchTerm = String(search || '').trim();
    let searchOrder = '';
    const fastSearchMode = String(req.query.searchMode || '');
    const fastSearchTerm = ['fast', 'fastPage'].includes(fastSearchMode) ? searchTerm : '';
    if (searchTerm && !fastSearchTerm) {
      where += ' AND (i.name LIKE ? OR i.itemCode LIKE ? OR i.sku LIKE ? OR i.barcode LIKE ?)';
      const term = `%${searchTerm}%`; params.push(term, term, term, term);
    }
    if (stockStatus === 'in_stock') where += ' AND COALESCE(i.currentStock,0) > COALESCE(i.minStockLevel,0) AND COALESCE(i.currentStock,0) > 0';
    else if (stockStatus === 'low_stock') where += ' AND COALESCE(i.currentStock,0) > 0 AND COALESCE(i.minStockLevel,0) > 0 AND COALESCE(i.currentStock,0) <= COALESCE(i.minStockLevel,0)';
    else if (stockStatus === 'out_of_stock') where += ' AND COALESCE(i.currentStock,0) <= 0';

    // Fast paginated Item Master search: use independent indexed seeks for
    // barcode/code/SKU/name, then merge distinct IDs. This preserves real page
    // counts without the broad OR + LIKE scan on every keypress.
    if (fastSearchMode === 'fastPage' && fastSearchTerm) {
      const branches: string[] = [];
      const branchParams: any[] = [];
      const addBranch = (column: 'barcode' | 'itemCode' | 'sku' | 'name', value: string, rank: number) => {
        branches.push(`SELECT i.id, ${rank} AS matchRank FROM items i${where} AND i.${column} ${rank < 3 ? '= ? COLLATE NOCASE' : 'LIKE ? COLLATE NOCASE'}`);
        branchParams.push(...params, value);
      };
      addBranch('barcode', fastSearchTerm, 0);
      addBranch('itemCode', fastSearchTerm, 1);
      addBranch('sku', fastSearchTerm, 2);
      const prefix = `${fastSearchTerm}%`;
      addBranch('barcode', prefix, 3);
      addBranch('itemCode', prefix, 4);
      addBranch('sku', prefix, 5);
      addBranch('name', prefix, 6);
      const matchesSql = `SELECT id, MIN(matchRank) AS matchRank FROM (${branches.join(' UNION ALL ')}) AS item_matches GROUP BY id`;
      const total = Number((db.prepare(`SELECT COUNT(*) AS total FROM (${matchesSql})`).get(...branchParams) as any)?.total || 0);
      if (total > 0) {
        const query = `SELECT i.*, c.name as categoryName, u.name as unitName, u.shortName as unitShortName,
          su.name as secondaryUnitName, su.shortName as secondaryUnitShortName, pu.name as priceUnitName, pu.shortName as priceUnitShortName, ic.name as companyName
          FROM items i JOIN (${matchesSql}) fm ON fm.id = i.id
          LEFT JOIN categories c ON i.categoryId = c.id LEFT JOIN units u ON i.unitId = u.id
          LEFT JOIN units su ON i.secondaryUnitId = su.id LEFT JOIN units pu ON i.priceUnitId = pu.id AND pu.firmId = i.firmId
          LEFT JOIN item_companies ic ON i.companyId = ic.id
          WHERE i.firmId = ? ORDER BY fm.matchRank ASC, i.name COLLATE NOCASE ASC, i.id ASC LIMIT ? OFFSET ?`;
        const rows = db.prepare(query).all(...branchParams, firmId, limit, offset);
        return res.json({ success: true, data: rows, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), hasPrevious: page > 1, hasNext: offset + rows.length < total } });
      }
      if (fastSearchTerm.length >= 3) {
        const term = `%${fastSearchTerm}%`;
        const fallbackWhere = `${where} AND (i.name LIKE ? OR i.itemCode LIKE ? OR i.sku LIKE ? OR i.barcode LIKE ?)`;
        const fallbackParams = [...params, term, term, term, term];
        const fallbackTotal = Number((db.prepare(`SELECT COUNT(*) AS total FROM items i${fallbackWhere}`).get(...fallbackParams) as any)?.total || 0);
        const fallbackQuery = `SELECT i.*, c.name as categoryName, u.name as unitName, u.shortName as unitShortName,
          su.name as secondaryUnitName, su.shortName as secondaryUnitShortName, pu.name as priceUnitName, pu.shortName as priceUnitShortName, ic.name as companyName
          FROM items i LEFT JOIN categories c ON i.categoryId = c.id LEFT JOIN units u ON i.unitId = u.id
          LEFT JOIN units su ON i.secondaryUnitId = su.id LEFT JOIN units pu ON i.priceUnitId = pu.id AND pu.firmId = i.firmId
          LEFT JOIN item_companies ic ON i.companyId = ic.id${fallbackWhere}
          ORDER BY i.name COLLATE NOCASE ASC, i.id ASC LIMIT ? OFFSET ?`;
        const rows = db.prepare(fallbackQuery).all(...fallbackParams, limit, offset);
        return res.json({ success: true, data: rows, pagination: { page, limit, total: fallbackTotal, totalPages: Math.max(1, Math.ceil(fallbackTotal / limit)), hasPrevious: page > 1, hasNext: offset + rows.length < fallbackTotal } });
      }
      return res.json({ success: true, data: [], pagination: { page, limit, total: 0, totalPages: 1, hasPrevious: page > 1, hasNext: false } });
    }

    // Fast item typeahead: each exact/prefix lookup is a separate indexed seek.
    // A single OR + COUNT query can scan the entire firm's catalogue (50k–500k rows)
    // on every keypress. Keep candidate reads bounded and preserve exact-code priority.
    if (fastSearchTerm) {
      const candidateLimit = Math.min(120, Math.max(limit + offset, 50));
      const rankedIds = new Map<string, number>();
      const readCandidates = (column: 'barcode' | 'itemCode' | 'sku' | 'name', value: string, exact: boolean, rank: number) => {
        const predicate = exact ? `i.${column} = ? COLLATE NOCASE` : `i.${column} LIKE ? COLLATE NOCASE`;
        const rows = db.prepare(`SELECT i.id FROM items i${where} AND ${predicate} ORDER BY i.${column} COLLATE NOCASE ASC, i.id ASC LIMIT ?`).all(...params, value, candidateLimit) as any[];
        rows.forEach((row:any) => {
          const id = String(row?.id || '');
          if (id && (!rankedIds.has(id) || rank < Number(rankedIds.get(id)))) rankedIds.set(id, rank);
        });
      };
      // Exact barcode/code/SKU matches come first, followed by indexed prefixes.
      readCandidates('barcode', fastSearchTerm, true, 0);
      readCandidates('itemCode', fastSearchTerm, true, 1);
      readCandidates('sku', fastSearchTerm, true, 2);
      const prefix = `${fastSearchTerm}%`;
      readCandidates('barcode', prefix, false, 3);
      readCandidates('itemCode', prefix, false, 4);
      readCandidates('sku', prefix, false, 5);
      readCandidates('name', prefix, false, 6);

      // Preserve legacy contains-search for longer terms only when no indexed
      // exact/prefix candidate exists. This is a one-off fallback, not the normal
      // per-keystroke path; callers remain debounced and request-sequence guarded.
      if (!rankedIds.size && fastSearchTerm.length >= 3) {
        const term = `%${fastSearchTerm}%`;
        const fallbackWhere = `${where} AND (i.name LIKE ? OR i.itemCode LIKE ? OR i.sku LIKE ? OR i.barcode LIKE ?)`;
        const fallback = db.prepare(`SELECT i.*, c.name as categoryName, u.name as unitName, u.shortName as unitShortName,
          su.name as secondaryUnitName, su.shortName as secondaryUnitShortName, pu.name as priceUnitName, pu.shortName as priceUnitShortName, ic.name as companyName
          FROM items i LEFT JOIN categories c ON i.categoryId = c.id LEFT JOIN units u ON i.unitId = u.id
          LEFT JOIN units su ON i.secondaryUnitId = su.id LEFT JOIN units pu ON i.priceUnitId = pu.id AND pu.firmId = i.firmId
          LEFT JOIN item_companies ic ON i.companyId = ic.id${fallbackWhere}
          ORDER BY i.name COLLATE NOCASE ASC, i.id ASC LIMIT ?`).all(...params, term, term, term, term, Math.max(limit, 50)) as any[];
        return res.json({ success: true, data: fallback, pagination: { page, limit, total: fallback.length, totalPages: 1, hasPrevious: page > 1, hasNext: fallback.length >= Math.max(limit, 50) } });
      }
      if (!rankedIds.size) return res.json({ success: true, data: [], pagination: { page, limit, total: 0, totalPages: 1, hasPrevious: page > 1, hasNext: false } });
      const ids = [...rankedIds.keys()];
      const placeholders = ids.map(() => '?').join(',');
      const fullRows = db.prepare(`SELECT i.*, c.name as categoryName, u.name as unitName, u.shortName as unitShortName,
        su.name as secondaryUnitName, su.shortName as secondaryUnitShortName, pu.name as priceUnitName, pu.shortName as priceUnitShortName, ic.name as companyName
        FROM items i LEFT JOIN categories c ON i.categoryId = c.id
        LEFT JOIN units u ON i.unitId = u.id LEFT JOIN units su ON i.secondaryUnitId = su.id
        LEFT JOIN units pu ON i.priceUnitId = pu.id AND pu.firmId = i.firmId
        LEFT JOIN item_companies ic ON i.companyId = ic.id
        WHERE i.firmId = ? AND i.id IN (${placeholders})`).all(firmId, ...ids) as any[];
      const rowById = new Map(fullRows.map((row:any) => [String(row.id), row]));
      const ordered = ids.map(id => ({ id, rank: Number(rankedIds.get(id) || 0), row: rowById.get(id) }))
        .filter(entry => !!entry.row)
        .sort((a,b) => a.rank - b.rank || String(a.row.name || '').localeCompare(String(b.row.name || ''), undefined, { sensitivity: 'base' }))
        .map(entry => entry.row);
      const pageRows = ordered.slice(offset, offset + limit);
      return res.json({ success: true, data: pageRows, pagination: { page, limit, total: ordered.length, totalPages: Math.max(1, Math.ceil(ordered.length / limit)), hasPrevious: page > 1, hasNext: ordered.length > offset + limit || [...rankedIds.values()].some(rank => rank >= 0) && ids.length >= candidateLimit } });
    }

    const total = paginated
      ? Number((db.prepare(`SELECT COUNT(*) AS total FROM items i${where}`).get(...params) as any)?.total || 0)
      : undefined;
    let query = `SELECT i.*, c.name as categoryName, u.name as unitName, u.shortName as unitShortName,
      su.name as secondaryUnitName, su.shortName as secondaryUnitShortName, pu.name as priceUnitName, pu.shortName as priceUnitShortName, ic.name as companyName
      FROM items i LEFT JOIN categories c ON i.categoryId = c.id
      LEFT JOIN units u ON i.unitId = u.id
      LEFT JOIN units su ON i.secondaryUnitId = su.id
      LEFT JOIN units pu ON i.priceUnitId = pu.id AND pu.firmId = i.firmId
      LEFT JOIN item_companies ic ON i.companyId = ic.id${where}
      ORDER BY ${searchOrder}i.name COLLATE NOCASE ASC, i.id ASC`;
    const items = paginated
      ? db.prepare(`${query} LIMIT ? OFFSET ?`).all(...params, limit, offset)
      : db.prepare(query).all(...params);
    if (paginated) return res.json({ success: true, data: items, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), hasPrevious: page > 1, hasNext: offset + items.length < total } });
    res.json({ success: true, data: items });
  } catch (err: any) {
    res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' });
  }
});

// GET complete item transaction history
router.get('/:id/history', (req: Request, res: Response) => {
  try {
    const { firmId, startDate, endDate, type } = req.query;
    const item = db.prepare('SELECT id, firmId, name, itemCode, sku, barcode, currentStock FROM items WHERE id=?').get(req.params.id) as any;
    if (!item) return res.status(404).json({ error:'Item not found' });
    if (firmId && item.firmId !== firmId) return res.status(403).json({ error:'Item does not belong to firm' });
    let q=`SELECT di.id, d.id AS documentId, d.documentType, d.documentNumber, d.documentDate, d.partyId, d.partyName, d.partyType, di.quantity, di.unit, di.unitId, di.isSecondaryUnit, di.baseQuantity, di.secondaryQuantity, di.secondaryUnitId, su.name AS secondaryUnitName, su.shortName AS secondaryUnitShortName, di.price, di.amount FROM document_items di JOIN documents d ON d.id=di.documentId LEFT JOIN units su ON su.id=di.secondaryUnitId WHERE di.itemId=? AND d.firmId=? AND d.isDeleted=0`;
    const params:any[]=[req.params.id,item.firmId];
    if(startDate){q+=' AND d.documentDate>=?';params.push(startDate)} if(endDate){q+=' AND d.documentDate<=?';params.push(endDate)} if(type){q+=' AND d.documentType=?';params.push(type)}
    q+=' ORDER BY d.documentDate DESC,d.createdAt DESC';
    const transactions=(db.prepare(q).all(params) as any[]).map(r=>({...r,direction:['purchase_invoice','purchase_return'].includes(r.documentType)?'purchase':['sale_invoice','sale_return'].includes(r.documentType)?'sale':'other'}));
    res.json({success:true,data:{item,transactions}});
  } catch(err:any){res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' })}
});

// POST upload/update item image
router.post('/:id/image', imageUpload.single('file'), (req: Request, res: Response) => {
  try {
    const { firmId } = req.body;
    const item = db.prepare('SELECT id, firmId, imageUrl FROM items WHERE id=?').get(req.params.id) as any;
    if (!item) return res.status(404).json({ error: 'Item not found' });
    if (firmId && item.firmId !== firmId) return res.status(403).json({ error: 'Item does not belong to firm' });
    if (!req.file) return res.status(400).json({ error: 'Image file is required' });
    if (item.imageUrl && item.imageUrl.startsWith('/uploads/items/')) {
      const oldPath = path.join(uploadRoot, item.imageUrl.replace(/^\/uploads\//, ''));
      if (fs.existsSync(oldPath)) { try { fs.unlinkSync(oldPath); } catch {} }
    }
    const imageUrl = `/uploads/items/${req.file.filename}`;
    db.prepare('UPDATE items SET imageUrl=?, updatedAt=? WHERE id=?').run(imageUrl, new Date().toISOString(), req.params.id);
    const updated = db.prepare('SELECT * FROM items WHERE id=?').get(req.params.id);
    res.json({ success: true, data: updated });
  } catch (err: any) { res.status(400).json({ error: err.message }); }
});

// Set opening stock independently. The current stock is adjusted by the delta so existing transaction movements are preserved.
router.put('/:id/opening-stock', (req: Request, res: Response) => {
  try {
    const firmId = String(req.body.firmId || '').trim();
    const openingStock = Math.max(0, Number(req.body.openingStock) || 0);
    if (!firmId) return res.status(400).json({ error: 'firmId required' });
    const item = db.prepare('SELECT id, firmId, type, openingStock, currentStock FROM items WHERE id=?').get(req.params.id) as any;
    if (!item || item.firmId !== firmId) return res.status(404).json({ error: 'Item not found' });
    if (String(item.type||'PRODUCT').toUpperCase()==='SERVICE') return res.status(400).json({ error: 'Service items do not use Opening Stock.' });
    const oldOpening = Number(item.openingStock || 0);
    const delta = openingStock - oldOpening;
    const tx = db.transaction(() => {
      const now = new Date().toISOString();
      db.prepare('UPDATE items SET openingStock=?, currentStock=COALESCE(currentStock,0)+?, updatedAt=? WHERE id=? AND firmId=?').run(openingStock, delta, now, req.params.id, firmId);
      const store:any = db.prepare("SELECT id FROM godowns WHERE firmId=? AND COALESCE(isActive,1)=1 ORDER BY CASE WHEN LOWER(TRIM(name))='main store' THEN 0 ELSE 1 END, isDefault DESC, name ASC LIMIT 1").get(firmId);
      if (store?.id && delta !== 0) {
        const stock:any = db.prepare('SELECT id FROM inventory_stock WHERE firmId=? AND itemId=? AND godownId=? ORDER BY rowid LIMIT 1').get(firmId, req.params.id, store.id);
        if (stock?.id) db.prepare('UPDATE inventory_stock SET quantity=COALESCE(quantity,0)+?,updatedAt=? WHERE id=?').run(delta, now, stock.id);
        else if (delta > 0) db.prepare('INSERT INTO inventory_stock(id,firmId,itemId,godownId,quantity,updatedAt) VALUES(?,?,?,?,?,?)').run(uuidv4(), firmId, req.params.id, store.id, delta, now);
      }
    });
    tx();
    res.json({ success:true, data: db.prepare('SELECT * FROM items WHERE id=?').get(req.params.id) });
  } catch (err:any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); }
});

// GET item by id
router.get('/:id', (req: Request, res: Response) => {
  try {
    const item = db.prepare(`SELECT i.*, c.name as categoryName, u.name as unitName, u.shortName as unitShortName,
      su.name as secondaryUnitName, su.shortName as secondaryUnitShortName, ic.name as companyName
      FROM items i LEFT JOIN categories c ON i.categoryId = c.id
      LEFT JOIN units u ON i.unitId = u.id
      LEFT JOIN units su ON i.secondaryUnitId = su.id
      LEFT JOIN item_companies ic ON i.companyId = ic.id
      WHERE i.id = ?`).get(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const requestedFirmId = String(req.query.firmId || '').trim();
    if (requestedFirmId && String((item as any).firmId) !== requestedFirmId) return res.status(403).json({ error: 'Item does not belong to firm' });
    res.json({ success: true, data: item });
  } catch (err: any) {
    res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' });
  }
});

// POST create item
router.post('/', (req: Request, res: Response) => {
  try {
    const now = new Date().toISOString();
    const id = uuidv4();
    const {
      firmId, name, type = 'PRODUCT', itemRole = 'FINISHED_GOOD', hsnCode, itemCode, accessionCode, sku, barcode, description, imageUrl,
      categoryId, companyId, unitId, secondaryUnitId, conversionFactor = 1, priceUnitId,
      mrp = 0, salePrice = 0, salePriceTaxInclusive = 0,
      saleDiscount = 0, saleDiscountType = 'percentage', maxDiscountPercentage = 100,
      purchasePrice = 0, purchasePriceTaxInclusive = 0,
      taxRate = '0', gstTaxCategory = 'TAXABLE', gstSupplyTreatment = 'taxable', openingStock: _requestedOpeningStock = 0, minStockLevel = 0,
      location, batchNumber, expiryDate, packing,
      enableBatchTracking = 0, enableSerialTracking = 0,
      isActive = 1, isFavorite = 0, allowNegativeStock = 0, decimalEnabled = 0, customRatesJson = '{}'
    } = req.body;

    if (!firmId || !name) return res.status(400).json({ error: 'firmId and name are required' });
    const normalizedType = String(type || 'PRODUCT').toUpperCase()==='SERVICE' ? 'SERVICE' : 'PRODUCT';
    const effectiveSecondaryUnitId = normalizedType==='SERVICE' ? null : secondaryUnitId;
    const effectiveMinStock = normalizedType==='SERVICE' ? 0 : Number(minStockLevel)||0;
    const effectiveBatchTracking = normalizedType==='SERVICE' ? 0 : (enableBatchTracking ? 1 : 0);
    const effectiveSerialTracking = normalizedType==='SERVICE' ? 0 : (enableSerialTracking ? 1 : 0);
    const openingStock = 0;
    const normalizedMaxDiscount = Math.min(100, Math.max(0, Number(maxDiscountPercentage ?? 100) || 0));
    const normalizedSaleDiscount = Math.max(0, Number(saleDiscount) || 0);
    if (saleDiscountType === 'percentage' && normalizedSaleDiscount > 100) return res.status(400).json({ error: 'Item discount percentage cannot exceed 100%' });
    const manufacturingEnabled = getVisibilitySettings(String(firmId)).manufacturing !== false;
    const effectiveItemRole = manufacturingEnabled && ['RAW_MATERIAL','FINISHED_GOOD'].includes(itemRole) ? itemRole : 'FINISHED_GOOD';
    const normalizedTaxRate = normalizeGstRate(taxRate);
    if (normalizedTaxRate === null) return res.status(400).json({ error: 'New items support GST rates 0%, 3%, 5%, 18% and 40%. 12% and 28% are retained for historical records only.' });
    if (!isGstTaxCategoryCode(gstTaxCategory)) return res.status(400).json({ error: 'Select a valid GST tax category.' });
    const allowedTreatments = ['taxable','zero_rated','exempt','nil_rated','non_gst','export','sez_without_payment','sez_with_payment','deemed_export','tax_free','stock_transfer'];
    if (!allowedTreatments.includes(String(gstSupplyTreatment))) return res.status(400).json({ error: 'Invalid GST supply treatment.' });
    const mrpSetting = getModuleSettings(String(firmId), 'items').mrpEnabled;
    const normalizedMrp = mrpSetting ? Number(mrp ?? 0) : 0;
    if (!Number.isFinite(normalizedMrp) || normalizedMrp < 0) return res.status(400).json({ error: 'MRP cannot be negative' });

    const normalizedName = String(name).trim();
    const precisionItem = { name: normalizedName, decimalEnabled: decimalEnabled ? 1 : 0 };
    assertItemQuantityPrecision(precisionItem, openingStock, 'Opening stock');
    assertItemQuantityPrecision(precisionItem, effectiveMinStock, 'Minimum stock level');
    // Item names may be similar/duplicate. Item Code is the identity field and is
    // unique by default; the firm can explicitly allow duplicate codes in Settings.
    const allowDuplicateCode = db.prepare("SELECT settingValue FROM firm_settings WHERE firmId=? AND settingType='items' AND settingKey='allowDuplicateItemCode'").get(firmId) as any;
    if (itemCode && String(allowDuplicateCode?.settingValue) !== 'true') {
      const duplicateCode = db.prepare('SELECT id FROM items WHERE firmId=? AND LOWER(TRIM(itemCode))=LOWER(?) AND isActive=1 LIMIT 1').get(firmId, String(itemCode).trim()) as any;
      if (duplicateCode) return res.status(409).json({ error: 'Item code already exists. Use a different item code or enable Allow Duplicate Item Code in Item Settings.' });
    }
    const itemSettings = getModuleSettings(String(firmId), 'items');
    const allowDuplicateItems = itemSettings.allowDuplicateItems;
    const allowDuplicateBarcode = itemSettings.allowDuplicateBarcode;
    const normalizedBarcode = String(barcode || '').trim();
    if (!allowDuplicateItems) {
      const duplicateName = db.prepare("SELECT id FROM items WHERE firmId=? AND isActive=1 AND lower(trim(name))=lower(trim(?)) LIMIT 1").get(firmId, normalizedName) as any;
      if (duplicateName) return res.status(409).json({ error: 'Item name already exists. Enable Allow Duplicate Items in Item Settings to create another item with the same name.' });
    }
    if (normalizedBarcode && !allowDuplicateBarcode) {
      const duplicateBarcode = db.prepare("SELECT id FROM items WHERE firmId=? AND lower(trim(COALESCE(barcode,'')))=lower(trim(?)) LIMIT 1").get(firmId, normalizedBarcode) as any;
      if (duplicateBarcode) return res.status(409).json({ error: 'Barcode already exists. Disable Allow Duplicate Barcode in Item Settings or enter a different barcode.' });
    }

    // Unit 2 (secondary/larger unit) is optional, but if provided it must have a
    // sensible conversion quantity into Unit 1 (base) — e.g. 1 Strip = 10 Tablets.
    const convFactor = effectiveSecondaryUnitId ? (parseFloat(conversionFactor) || 1) : 1;
    if (effectiveSecondaryUnitId && convFactor <= 0) {
      return res.status(400).json({ error: 'Conversion quantity must be greater than 0' });
    }
    const itemPriceSettings = getModuleSettings(String(firmId), 'items');
    const effectivePriceUnitId = String(normalizedType==='SERVICE' ? (unitId||'') : (priceUnitId || (itemPriceSettings.priceUnitBasisEnabled && itemPriceSettings.priceUnitBasis === 'unit2' && effectiveSecondaryUnitId ? effectiveSecondaryUnitId : unitId) || ''));
    if (effectivePriceUnitId && ![String(unitId || ''), String(effectiveSecondaryUnitId || '')].includes(effectivePriceUnitId)) return res.status(400).json({ error: 'Price unit must be Unit 1 or Unit 2 for this item' });

    db.prepare(`
      INSERT INTO items (id, firmId, name, type, itemRole, hsnCode, itemCode, accessionCode, sku, barcode, description, imageUrl,
        categoryId, companyId, unitId, secondaryUnitId, conversionFactor, priceUnitId,
        mrp, salePrice, salePriceTaxInclusive, saleDiscount, saleDiscountType, maxDiscountPercentage,
        purchasePrice, purchasePriceTaxInclusive, taxRate, gstTaxCategory, gstSupplyTreatment, openingStock, currentStock,
        minStockLevel, location, batchNumber, expiryDate, packing,
        enableBatchTracking, enableSerialTracking, isActive, isFavorite, allowNegativeStock, decimalEnabled, customRatesJson,
        createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, firmId, name, normalizedType, effectiveItemRole, hsnCode, itemCode, accessionCode || null, sku || null, normalizedBarcode || null, description, imageUrl,
      categoryId, companyId, unitId, effectiveSecondaryUnitId || null, convFactor, effectivePriceUnitId || null,
      normalizedMrp, salePrice, salePriceTaxInclusive ? 1 : 0,
      normalizedSaleDiscount, saleDiscountType, normalizedMaxDiscount, purchasePrice, purchasePriceTaxInclusive ? 1 : 0,
      normalizedTaxRate, gstTaxCategory, gstSupplyTreatment, openingStock, openingStock, effectiveMinStock, location, normalizedType==='SERVICE'?null:batchNumber, normalizedType==='SERVICE'?null:expiryDate, packing,
      effectiveBatchTracking, effectiveSerialTracking,
      isActive ? 1 : 0, isFavorite ? 1 : 0, allowNegativeStock ? 1 : 0, decimalEnabled ? 1 : 0, normalizeCustomRates(customRatesJson), now, now);

    // Opening Stock is entered only through the dedicated Opening Stock workflow.
    // Ignore legacy item-creation input to prevent stock being applied twice.

    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
    res.status(201).json({ success: true, data: item });
  } catch (err: any) {
    res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' });
  }
});

// PUT update item
router.put('/:id', (req: Request, res: Response) => {
  try {
    const now = new Date().toISOString();
    const {
      name, type, itemRole, hsnCode, itemCode, accessionCode, sku, barcode, description, imageUrl,
      categoryId, companyId, unitId, secondaryUnitId, conversionFactor, priceUnitId,
      mrp, salePrice, salePriceTaxInclusive,
      saleDiscount, saleDiscountType, maxDiscountPercentage, purchasePrice, purchasePriceTaxInclusive,
      taxRate, gstTaxCategory, gstSupplyTreatment, minStockLevel, location, batchNumber, expiryDate, packing,
      enableBatchTracking, enableSerialTracking, isActive, isFavorite, allowNegativeStock, decimalEnabled, customRatesJson
    } = req.body;

    const currentTypeRow:any=db.prepare('SELECT type,currentStock FROM items WHERE id=? AND firmId=?').get(req.params.id,req.body.firmId);
    const activeBatchStock:any=db.prepare('SELECT COALESCE(SUM(CASE WHEN quantity>0 THEN quantity ELSE 0 END),0) qty FROM inventory_batches WHERE itemId=? AND firmId=?').get(req.params.id,req.body.firmId);
    const normalizedType = String(type || currentTypeRow?.type || 'PRODUCT').toUpperCase()==='SERVICE' ? 'SERVICE' : 'PRODUCT';
    if(normalizedType==='SERVICE' && String(currentTypeRow?.type||'PRODUCT').toUpperCase()!=='SERVICE' && (Number(currentTypeRow?.currentStock||0)>0 || Number(activeBatchStock?.qty||0)>0)) return res.status(409).json({error:'Reduce existing product and batch stock to zero before changing it to a Service item.'});
    const effectiveSecondaryUnitId = normalizedType==='SERVICE' ? null : secondaryUnitId;
    const effectiveMinStock = normalizedType==='SERVICE' ? 0 : Number(minStockLevel)||0;
    const effectiveBatchTracking = normalizedType==='SERVICE' ? 0 : (enableBatchTracking ? 1 : 0);
    const effectiveSerialTracking = normalizedType==='SERVICE' ? 0 : (enableSerialTracking ? 1 : 0);
    const convFactor = effectiveSecondaryUnitId ? (parseFloat(conversionFactor) || 1) : 1;
    if (effectiveSecondaryUnitId && convFactor <= 0) {
      return res.status(400).json({ error: 'Conversion quantity must be greater than 0' });
    }

    const normalizedName = String(name || '').trim();
    if (!normalizedName) return res.status(400).json({ error: 'Item name is required' });
    const manufacturingEnabled = getVisibilitySettings(String(req.body.firmId)).manufacturing !== false;
    const existingItemRole = (db.prepare('SELECT itemRole FROM items WHERE id=? AND firmId=?').get(req.params.id, req.body.firmId) as any)?.itemRole;
    const effectiveItemRole = manufacturingEnabled && ['RAW_MATERIAL','FINISHED_GOOD'].includes(itemRole) ? itemRole : (existingItemRole || 'FINISHED_GOOD');
    const normalizedTaxRate = normalizeGstRate(taxRate, true);
    if (normalizedTaxRate === null) return res.status(400).json({ error: 'Unsupported GST rate. Historical 12%/28% values may be retained; new rates are 0%, 3%, 5%, 18%, 40%.' });
    if (gstTaxCategory !== undefined && !isGstTaxCategoryCode(gstTaxCategory)) return res.status(400).json({ error: 'Select a valid GST tax category.' });
    const allowedTreatments = ['taxable','zero_rated','exempt','nil_rated','non_gst','export','sez_without_payment','sez_with_payment','deemed_export','tax_free','stock_transfer'];
    if (gstSupplyTreatment !== undefined && !allowedTreatments.includes(String(gstSupplyTreatment))) return res.status(400).json({ error: 'Invalid GST supply treatment.' });
    const existingMrp = Number((db.prepare('SELECT mrp FROM items WHERE id=? AND firmId=?').get(req.params.id, req.body.firmId) as any)?.mrp ?? 0);
    const mrpSetting = getModuleSettings(String(req.body.firmId), 'items').mrpEnabled;
    const normalizedMrp = mrpSetting ? Number(mrp ?? 0) : existingMrp;
    const normalizedMaxDiscount = Math.min(100, Math.max(0, Number(maxDiscountPercentage ?? 100) || 0));
    const normalizedSaleDiscount = Math.max(0, Number(saleDiscount) || 0);
    if (saleDiscountType === 'percentage' && normalizedSaleDiscount > 100) return res.status(400).json({ error: 'Item discount percentage cannot exceed 100%' });
    if (!Number.isFinite(normalizedMrp) || normalizedMrp < 0) return res.status(400).json({ error: 'MRP cannot be negative' });
    const precisionItem = { name: normalizedName, decimalEnabled: decimalEnabled ? 1 : 0 };
    const current:any = db.prepare('SELECT name,openingStock,minStockLevel,unitId,secondaryUnitId,priceUnitId,type FROM items WHERE id=? AND firmId=?').get(req.params.id, req.body.firmId);
    const requestedPriceUnitId = String(normalizedType==='SERVICE' ? (unitId||current?.unitId||'') : (priceUnitId || current?.priceUnitId || unitId || current?.unitId || ''));
    const allowedPriceUnitIds = [String(unitId || current?.unitId || ''), String(effectiveSecondaryUnitId || '')].filter(Boolean);
    // If Unit 2 is removed, keep the canonical Unit 1 prices unchanged and
    // safely re-label their basis as Unit 1 instead of blocking the item edit.
    const effectivePriceUnitId = allowedPriceUnitIds.includes(requestedPriceUnitId) ? requestedPriceUnitId : String(unitId || current?.unitId || '');
    assertItemQuantityPrecision(precisionItem, current?.openingStock ?? 0, 'Opening stock');
    assertItemQuantityPrecision(precisionItem, effectiveMinStock, 'Minimum stock level');
    const allowDuplicateCode = db.prepare("SELECT settingValue FROM firm_settings WHERE firmId=? AND settingType='items' AND settingKey='allowDuplicateItemCode'").get(req.body.firmId) as any;
    if (itemCode && String(allowDuplicateCode?.settingValue) !== 'true') {
      const duplicateCode = db.prepare('SELECT id FROM items WHERE firmId=? AND id<>? AND LOWER(TRIM(itemCode))=LOWER(?) AND isActive=1 LIMIT 1').get(req.body.firmId, req.params.id, String(itemCode).trim()) as any;
      if (duplicateCode) return res.status(409).json({ error: 'Item code already exists. Use a different item code or enable Allow Duplicate Item Code in Item Settings.' });
    }
    const itemSettings = getModuleSettings(String(req.body.firmId), 'items');
    const allowDuplicateItems = itemSettings.allowDuplicateItems;
    const allowDuplicateBarcode = itemSettings.allowDuplicateBarcode;
    const normalizedBarcode = String(barcode || '').trim();
    if (!allowDuplicateItems && String(current?.name || '').trim().toLowerCase() !== normalizedName.toLowerCase()) {
      const duplicateName = db.prepare("SELECT id FROM items WHERE firmId=? AND id<>? AND isActive=1 AND lower(trim(name))=lower(trim(?)) LIMIT 1").get(req.body.firmId, req.params.id, normalizedName) as any;
      if (duplicateName) return res.status(409).json({ error: 'Item name already exists. Enable Allow Duplicate Items in Item Settings to create another item with the same name.' });
    }
    if (normalizedBarcode && !allowDuplicateBarcode) {
      const duplicateBarcode = db.prepare("SELECT id FROM items WHERE firmId=? AND id<>? AND lower(trim(COALESCE(barcode,'')))=lower(trim(?)) LIMIT 1").get(req.body.firmId, req.params.id, normalizedBarcode) as any;
      if (duplicateBarcode) return res.status(409).json({ error: 'Barcode already exists. Disable Allow Duplicate Barcode in Item Settings or enter a different barcode.' });
    }

    db.prepare(`
      UPDATE items SET name=?, type=?, itemRole=?, hsnCode=?, itemCode=?, accessionCode=?, sku=?, barcode=?, description=?, imageUrl=?,
        categoryId=?, companyId=?, unitId=?, secondaryUnitId=?, conversionFactor=?, priceUnitId=?,
        mrp=?, salePrice=?, salePriceTaxInclusive=?, saleDiscount=?,
        saleDiscountType=?, maxDiscountPercentage=?, purchasePrice=?, purchasePriceTaxInclusive=?, taxRate=?, gstTaxCategory=?, gstSupplyTreatment=?,
        minStockLevel=?, location=?, batchNumber=?, expiryDate=?, packing=?,
        enableBatchTracking=?, enableSerialTracking=?, isActive=?, isFavorite=?,
        allowNegativeStock=?, decimalEnabled=?, customRatesJson=?, updatedAt=? WHERE id=?
    `).run(name, normalizedType, effectiveItemRole, hsnCode, itemCode, accessionCode || null, sku, normalizedBarcode || null, description, imageUrl,
      categoryId, companyId, unitId, effectiveSecondaryUnitId || null, convFactor, effectivePriceUnitId || null,
      normalizedMrp, salePrice, salePriceTaxInclusive ? 1 : 0,
      normalizedSaleDiscount, saleDiscountType, normalizedMaxDiscount, purchasePrice, purchasePriceTaxInclusive ? 1 : 0,
      normalizedTaxRate, gstTaxCategory || 'TAXABLE', gstSupplyTreatment || 'taxable', effectiveMinStock, location, normalizedType==='SERVICE'?null:batchNumber, normalizedType==='SERVICE'?null:expiryDate, packing,
      effectiveBatchTracking, effectiveSerialTracking,
      isActive ? 1 : 0, isFavorite ? 1 : 0, allowNegativeStock ? 1 : 0, decimalEnabled ? 1 : 0, normalizeCustomRates(customRatesJson ?? (db.prepare('SELECT customRatesJson FROM items WHERE id=? AND firmId=?').get(req.params.id, req.body.firmId) as any)?.customRatesJson), now, req.params.id);

    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
    res.json({ success: true, data: item });
  } catch (err: any) {
    res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' });
  }
});

// Transaction guard: an item with any posted/held/cancelled document reference is never hard-deleted/deactivated.
router.get('/:id/transaction-check', (req: Request, res: Response) => {
  try {
    const item:any=db.prepare('SELECT id,firmId,name FROM items WHERE id=?').get(req.params.id);
    if(!item) return res.status(404).json({error:'Item not found'});
    const firmId=String(req.query.firmId||item.firmId);
    if(firmId!==String(item.firmId)) return res.status(403).json({error:'Item does not belong to firm'});
    const deps:any=db.prepare(`SELECT
      (SELECT COUNT(*) FROM document_items di JOIN documents d ON d.id=di.documentId WHERE di.itemId=? AND d.firmId=?) documents,
      (SELECT COUNT(*) FROM counter_sale_items csi WHERE csi.itemId=? AND csi.firmId=?) counterSales,
      (SELECT COUNT(*) FROM stock_transfer_items sti WHERE sti.itemId=? AND sti.firmId=?) stockTransfers,
      (SELECT COUNT(*) FROM job_work_lines jwl JOIN job_work_orders jwo ON jwo.id=jwl.orderId WHERE jwl.itemId=? AND jwo.firmId=?) jobWork,
      (SELECT COUNT(*) FROM inventory_batches WHERE itemId=? AND firmId=? AND COALESCE(quantity,0)>0) batchesWithStock,
      (SELECT COUNT(*) FROM inventory_stock WHERE itemId=? AND firmId=? AND ABS(COALESCE(quantity,0))>0.0001) godownStock,
      (SELECT COUNT(*) FROM items WHERE id=? AND firmId=? AND ABS(COALESCE(openingStock,0))>0.0001) openingStock`).get(req.params.id,firmId,req.params.id,firmId,req.params.id,firmId,req.params.id,firmId,req.params.id,firmId,req.params.id,firmId,req.params.id,firmId) as any;
    const transactionCount=Number(deps.documents||0)+Number(deps.counterSales||0);
    const dependencyCount=transactionCount+Number(deps.stockTransfers||0)+Number(deps.jobWork||0)+Number(deps.batchesWithStock||0)+Number(deps.godownStock||0)+Number(deps.openingStock||0);
    res.json({success:true,data:{hasTransactions:transactionCount>0,transactionCount,hasDependencies:dependencyCount>0,dependencyCount,dependencies:deps,itemId:item.id,firmId}});
  } catch(err:any){res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' });}
});

// Soft-delete only after the backend verifies every stock and transaction relationship.
router.delete('/:id', (req: Request, res: Response) => {
  try {
    const item:any=db.prepare('SELECT id,firmId,name,isActive FROM items WHERE id=?').get(req.params.id);
    if(!item) return res.status(404).json({error:'Item not found'});
    const firmId=String(req.body?.firmId||req.query?.firmId||item.firmId);
    if(firmId!==String(item.firmId)) return res.status(403).json({error:'Item does not belong to firm'});
    const deps:any=db.prepare(`SELECT
      (SELECT COUNT(*) FROM document_items di JOIN documents d ON d.id=di.documentId WHERE di.itemId=? AND d.firmId=?) documents,
      (SELECT COUNT(*) FROM counter_sale_items csi WHERE csi.itemId=? AND csi.firmId=?) counterSales,
      (SELECT COUNT(*) FROM stock_transfer_items sti WHERE sti.itemId=? AND sti.firmId=?) stockTransfers,
      (SELECT COUNT(*) FROM job_work_lines jwl JOIN job_work_orders jwo ON jwo.id=jwl.orderId WHERE jwl.itemId=? AND jwo.firmId=?) jobWork,
      (SELECT COUNT(*) FROM inventory_batches WHERE itemId=? AND firmId=? AND COALESCE(quantity,0)>0) batchesWithStock,
      (SELECT COUNT(*) FROM inventory_stock WHERE itemId=? AND firmId=? AND ABS(COALESCE(quantity,0))>0.0001) godownStock,
      (SELECT COUNT(*) FROM items WHERE id=? AND firmId=? AND ABS(COALESCE(openingStock,0))>0.0001) openingStock`).get(item.id,firmId,item.id,firmId,item.id,firmId,item.id,firmId,item.id,firmId,item.id,firmId,item.id,firmId) as any;
    const dependencyCount=Object.values(deps as Record<string, unknown>).reduce<number>((sum, value) => sum + Number(value ?? 0), 0);
    if(dependencyCount>0) return res.status(409).json({error:'Item cannot be deleted because it is linked to transactions, stock, transfers or job-work records.',data:{hasDependencies:true,dependencyCount,dependencies:deps}});
    const changed=db.prepare('UPDATE items SET isActive=0, updatedAt=? WHERE id=? AND firmId=? AND COALESCE(isActive,1)=1').run(new Date().toISOString(),item.id,firmId);
    if(!changed.changes) return res.status(409).json({error:'Item is already inactive.'});
    res.json({success:true,message:'Item moved to Recycle Bin'});
  } catch(err:any){res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' });}
});

// GET stock summary
router.get('/stock/summary', (req: Request, res: Response) => {
  try {
    const { firmId } = req.query;
    const items = db.prepare(`
      SELECT id, name, currentStock, minStockLevel, salePrice, purchasePrice
      FROM items WHERE firmId = ? AND type = 'PRODUCT' AND isActive = 1
      ORDER BY name ASC
    `).all([firmId]);
    res.json({ success: true, data: items });
  } catch (err: any) {
    res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' });
  }
});

export default router;



