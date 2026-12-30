// Only transaction-local candidate structures may be written during preview.
export function guardNvPreviewStatement(sql) {
  const statement=String(sql).replace(/--[^\n]*/g,'').trim();
  if (!/^(?:SELECT\b|WITH before_rows AS \(|SET LOCAL (?:statement_timeout|jit|enable_nestloop)\b|CREATE TEMP TABLE nv_[a-z0-9_]+\b|CREATE (?:UNIQUE )?INDEX ON nv_[a-z0-9_]+\b|ANALYZE nv_[a-z0-9_]+\b|INSERT INTO nv_[a-z0-9_]+\b)/i.test(statement)
      || /;\s*\S/.test(statement)) throw Error('NV_PREVIEW_UNAPPROVED_STATEMENT');
}
