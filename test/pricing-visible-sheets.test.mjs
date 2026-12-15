import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import {workbookToSheetJson} from '../scripts/pricing/workbookToSheetJson.js';

test('import only visible price sheets; preserve source names and rows',()=>{
 const workbook=XLSX.utils.book_new();
 for(const name of ['VISIBLE','HIDDEN','VERY_HIDDEN'])
   XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([['VIGENCIA','01-12-2026']]),name);
 workbook.Workbook={Sheets:[{Hidden:0},{Hidden:1},{Hidden:2}]};
 const buffer=XLSX.write(workbook,{type:'buffer',bookType:'xlsb'});
 const sheets=workbookToSheetJson(buffer,'PRECIOS.xlsb');
 assert.deepEqual(sheets.map(s=>s.source_sheet),['VISIBLE']);
 assert.equal(sheets[0].source_file,'PRECIOS.xlsb');
 assert.equal(sheets[0].rows[0].row,1);
});
