/**
 * SQL-aware auth.uid() call detection and rewrite.
 * String literals, quoted identifiers, and comments are ignored.
 * Dollar-quoted function bodies are scanned as SQL so AUTH.UID() calls are not missed.
 */

export interface AuthUidCall {
  start: number;
  end: number;
  text: string;
  alreadyCast: boolean;
}

interface ScanRegion {
  start: number;
  end: number;
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_\u0080-\uFFFF]/.test(ch);
}

function isIdentCont(ch: string): boolean {
  return /[A-Za-z0-9_$\u0080-\uFFFF]/.test(ch);
}

function skipWhitespaceAndComments(sql: string, index: number): number {
  let i = index;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      let depth = 1;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function protectedRegions(sql: string): ScanRegion[] {
  const regions: ScanRegion[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      const start = i;
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      regions.push({ start, end: i });
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      regions.push({ start, end: i });
      continue;
    }
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      regions.push({ start, end: i });
      continue;
    }
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'") {
      const start = i;
      i += 2;
      while (i < sql.length) {
        if (sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      regions.push({ start, end: i });
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      regions.push({ start, end: i });
      continue;
    }
    i += 1;
  }
  return regions;
}

function inProtectedRegion(regions: ScanRegion[], index: number): boolean {
  return regions.some((region) => index >= region.start && index < region.end);
}

function readUnquotedIdent(sql: string, index: number): { value: string; end: number } | null {
  if (!isIdentStart(sql[index] ?? '')) return null;
  let i = index + 1;
  while (i < sql.length && isIdentCont(sql[i])) i += 1;
  return { value: sql.slice(index, i), end: i };
}

function readQuotedIdent(sql: string, index: number): { value: string; end: number } | null {
  if (sql[index] !== '"') return null;
  let i = index + 1;
  let value = '';
  while (i < sql.length) {
    if (sql[i] === '"' && sql[i + 1] === '"') {
      value += '"';
      i += 2;
      continue;
    }
    if (sql[i] === '"') {
      return { value, end: i + 1 };
    }
    value += sql[i];
    i += 1;
  }
  return null;
}

function readIdent(sql: string, index: number): { value: string; end: number; quoted: boolean } | null {
  const quoted = readQuotedIdent(sql, index);
  if (quoted) return { ...quoted, quoted: true };
  const unquoted = readUnquotedIdent(sql, index);
  if (unquoted) return { ...unquoted, quoted: false };
  return null;
}

function callAlreadyCast(sql: string, callEnd: number): boolean {
  let i = skipWhitespaceAndComments(sql, callEnd);
  while (sql[i] === ')') {
    i = skipWhitespaceAndComments(sql, i + 1);
  }
  return sql[i] === ':' && sql[i + 1] === ':';
}

export function findAuthUidCalls(sql: string): AuthUidCall[] {
  const regions = protectedRegions(sql);
  const calls: AuthUidCall[] = [];
  let i = 0;
  while (i < sql.length) {
    if (inProtectedRegion(regions, i)) {
      const region = regions.find((item) => i >= item.start && i < item.end);
      i = region?.end ?? i + 1;
      continue;
    }
    const ident = readIdent(sql, i);
    if (!ident) {
      i += 1;
      continue;
    }
    const first = ident.quoted ? ident.value : ident.value.toLowerCase();
    let cursor = skipWhitespaceAndComments(sql, ident.end);
    let schema: string | undefined;
    let func = first;
    let funcQuoted = ident.quoted;
    if (sql[cursor] === '.') {
      schema = first;
      cursor = skipWhitespaceAndComments(sql, cursor + 1);
      const next = readIdent(sql, cursor);
      if (!next) {
        i = ident.end;
        continue;
      }
      func = next.quoted ? next.value : next.value.toLowerCase();
      funcQuoted = next.quoted;
      cursor = skipWhitespaceAndComments(sql, next.end);
    }
    if (funcQuoted || func !== 'uid' || sql[cursor] !== '(') {
      i = ident.end;
      continue;
    }
    if (schema !== undefined && schema !== 'auth') {
      i = ident.end;
      continue;
    }
    if (schema === undefined) {
      const prev = i > 0 ? sql[i - 1] : undefined;
      if (prev && (isIdentCont(prev) || prev === '.' || prev === '"')) {
        i = ident.end;
        continue;
      }
    }
    let depth = 0;
    let end = cursor;
    while (end < sql.length) {
      if (sql[end] === '(') depth += 1;
      if (sql[end] === ')') {
        depth -= 1;
        if (depth === 0) {
          end += 1;
          break;
        }
      }
      end += 1;
    }
    calls.push({
      start: i,
      end,
      text: sql.slice(i, end),
      alreadyCast: callAlreadyCast(sql, end),
    });
    i = end;
  }
  return calls;
}

export function containsAuthUidCall(sql: string | null | undefined): boolean {
  return Boolean(sql && findAuthUidCalls(sql).length > 0);
}

function comparedColumnName(expression: string, call: AuthUidCall): string | undefined {
  const before = expression.slice(0, call.start);
  const after = expression.slice(call.end);
  const left =
    /(?:^|[^\w."])((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)\s*=\s*$/.exec(before);
  if (left) {
    const raw = left[1].includes('.') ? left[1].slice(left[1].lastIndexOf('.') + 1) : left[1];
    return raw.replace(/"/g, '').toLowerCase();
  }
  const right = /^\s*=\s*((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)/.exec(after);
  if (right) {
    const raw = right[1].includes('.') ? right[1].slice(right[1].lastIndexOf('.') + 1) : right[1];
    return raw.replace(/"/g, '').toLowerCase();
  }
  return undefined;
}

function isTextLikeColumnType(type: string | undefined): boolean {
  if (!type) return false;
  return /^(text|character varying|varchar|character|citext)\b/i.test(type.trim());
}

export function rewriteAuthUidCalls(
  expression: string,
  columnTypes?: Map<string, string>,
): { sql: string; rewrites: string[] } {
  const calls = findAuthUidCalls(expression);
  const rewrites: string[] = [];
  let sql = '';
  let cursor = 0;
  for (const call of calls) {
    sql += expression.slice(cursor, call.start);
    const skipTextComparison =
      columnTypes &&
      (() => {
        const column = comparedColumnName(expression, call);
        return Boolean(column && isTextLikeColumnType(columnTypes.get(column)));
      })();
    if (call.alreadyCast || skipTextComparison) {
      sql += call.text;
    } else {
      sql += 'auth.uid()::uuid';
      rewrites.push(call.text);
    }
    cursor = call.end;
  }
  sql += expression.slice(cursor);
  return { sql, rewrites };
}

export function literalContainsRewrittenAuthUid(sql: string): boolean {
  const regions = protectedRegions(sql);
  return regions.some((region) => {
    const text = sql.slice(region.start, region.end);
    return /auth\.uid\(\)\s*::\s*uuid/i.test(text);
  });
}
