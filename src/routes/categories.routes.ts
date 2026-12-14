import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../lib/db';
const router = Router();

// Canonical category identity: normalize compatibility characters, invisible
// formatting marks and whitespace before comparing names.
function normalizeCategoryName(value: unknown): string {
  return String(value ?? '').normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '').replace(/[\u00A0\u202F]/g, ' ').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
}
function categoryKey(value: unknown): string { return normalizeCategoryName(value).toLocaleLowerCase('en-IN'); }

function ensureCategoryTable(){
  db.exec(`CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY, firmId TEXT NOT NULL, name TEXT NOT NULL,
    type TEXT CHECK(type IN ('item','party','expense')) DEFAULT 'item',
    accountGroup TEXT, accountNature TEXT, isSystemLedger INTEGER DEFAULT 0,
    createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_categories_firm_type ON categories(firmId,type)');
}

router.get('/', (req: Request, res: Response) => { try { ensureCategoryTable(); const firmId=String(req.query.firmId||'').trim(); if(!firmId)return res.status(400).json({error:'firmId is required'}); const { type } = req.query; let q = 'SELECT * FROM categories WHERE firmId = ?'; const p: any[] = [firmId]; if (type) { q += ' AND type = ?'; p.push(String(type)); } q += ' ORDER BY name COLLATE NOCASE, createdAt, id'; const rows=db.prepare(q).all(p) as any[]; const grouped=new Map<string,any>(); for(const row of rows){ const cleanName=normalizeCategoryName(row.name); const key=String(row.type||'item')+'::'+categoryKey(cleanName); if(!cleanName)continue; const found=grouped.get(key); if(found){ found.aliasIds.push(String(row.id)); } else grouped.set(key,{...row,name:cleanName,aliasIds:[String(row.id)]}); } res.json({ success: true, data: [...grouped.values()] }); } catch (err: any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); } });

router.post('/', (req: Request, res: Response) => {
  try {
    ensureCategoryTable();
    const firmId=String(req.body?.firmId||'').trim();
    const name=normalizeCategoryName(req.body?.name);
    const type=String(req.body?.type||'item').trim().toLowerCase();
    if(!firmId) return res.status(400).json({success:false,error:'firmId is required',code:'FIRM_ID_REQUIRED'});
    if(!name) return res.status(400).json({success:false,error:'Category name is required',code:'CATEGORY_NAME_REQUIRED'});
    if(!['item','party','expense'].includes(type)) return res.status(400).json({success:false,error:'Invalid category type',code:'INVALID_CATEGORY_TYPE'});
    if(!db.prepare('SELECT id FROM firms WHERE id=?').get(firmId)) return res.status(404).json({success:false,error:'Company not found',code:'FIRM_NOT_FOUND'});
    const create=db.transaction(()=>{
      const existing=db.prepare('SELECT id,name FROM categories WHERE firmId=? AND type=? ORDER BY createdAt,id').all(firmId,type) as any[];
      const duplicate=existing.find(row=>categoryKey(row.name)===categoryKey(name));
      if(duplicate) return { duplicate };
      const now=new Date().toISOString(),id=uuidv4();
      db.prepare('INSERT INTO categories (id,firmId,name,type,createdAt,updatedAt) VALUES (?,?,?,?,?,?)').run(id,firmId,name,type,now,now);
      return { row:db.prepare('SELECT * FROM categories WHERE id=?').get(id) };
    });
    const result=create();
    if(result.duplicate) return res.status(409).json({success:false,error:'Category already exists for this company',code:'CATEGORY_EXISTS',data:{id:result.duplicate.id}});
    res.status(201).json({success:true,data:result.row});
  } catch(err:any) {
    console.error('[categories] create failed:',err?.message||err);
    res.status(500).json({success:false,error:'An unexpected error occurred. Please try again or contact BizzPro support.',code:'CATEGORY_CREATE_FAILED'});
  }
});

router.put('/:id', (req: Request, res: Response) => { try { ensureCategoryTable(); const firmId=String(req.body?.firmId||'').trim(); const name=normalizeCategoryName(req.body?.name); if(!firmId)return res.status(400).json({success:false,error:'firmId is required',code:'FIRM_ID_REQUIRED'}); if(!name)return res.status(400).json({success:false,error:'Category name is required',code:'CATEGORY_NAME_REQUIRED'}); const update=db.transaction(()=>{ const current=db.prepare('SELECT id,type FROM categories WHERE id=? AND firmId=?').get(req.params.id,firmId) as any; if(!current)return {missing:true}; const rows=db.prepare('SELECT id,name FROM categories WHERE firmId=? AND type=? AND id<>?').all(firmId,current.type,req.params.id) as any[]; const duplicate=rows.find(row=>categoryKey(row.name)===categoryKey(name)); if(duplicate)return {duplicate}; db.prepare('UPDATE categories SET name=?,updatedAt=? WHERE id=? AND firmId=?').run(name,new Date().toISOString(),req.params.id,firmId); return {ok:true}; }); const result=update(); if(result.missing)return res.status(404).json({success:false,error:'Category not found',code:'CATEGORY_NOT_FOUND'}); if(result.duplicate)return res.status(409).json({success:false,error:'Category already exists for this company',code:'CATEGORY_EXISTS',data:{id:result.duplicate.id}}); res.json({success:true}); } catch (err: any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); } });
router.delete('/:id', (req: Request, res: Response) => { try { ensureCategoryTable(); const firmId=String(req.query.firmId||req.body?.firmId||'').trim(); if(!firmId)return res.status(400).json({success:false,error:'firmId is required',code:'FIRM_ID_REQUIRED'}); const result=db.prepare('DELETE FROM categories WHERE id=? AND firmId=?').run(req.params.id,firmId); if(!result.changes)return res.status(404).json({success:false,error:'Category not found',code:'CATEGORY_NOT_FOUND'}); res.json({ success: true }); } catch (err: any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); } });
export default router;
