/**
 * SQL-aware auth.uid() call detection and rewrite.
 * String literals, comments, and nested dollar-quoted literals are ignored.
 * Function-body dollar quotes are scanned as SQL so AUTH.UID() calls are not missed.
 * Quoted lowercase "auth"."uid"() denotes the same PostgreSQL function as auth.uid().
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

/** Dollar-quote tags follow identifier rules but cannot contain `$`. */
function isDollarTagCont(ch: string): boolean {
  return /[A-Za-z0-9_\u0080-\uFFFF]/.test(ch);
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

function readDollarTag(sql: string, index: number): string | null {
  if (sql[index] !== '$') return null;
  let i = index + 1;
  if (sql[i] === '$') return '$$';
  if (!isIdentStart(sql[i] ?? '')) return null;
  i += 1;
  while (i < sql.length && isDollarTagCont(sql[i])) i += 1;
  if (sql[i] !== '$') return null;
  return sql.slice(index, i + 1);
}

function skipStringOrComment(sql: string, index: number): number | null {
  const ch = sql[index];
  if (ch === '-' && sql[index + 1] === '-') {
    let i = index + 2;
    while (i < sql.length && sql[i] !== '\n') i += 1;
    return i;
  }
  if (ch === '/' && sql[index + 1] === '*') {
    let i = index + 2;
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
    return i;
  }
  if (ch === "'") {
    let i = index + 1;
    while (i < sql.length) {
      if (sql[i] === "'" && sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (sql[i] === "'") return i + 1;
      i += 1;
    }
    return sql.length;
  }
  if ((ch === 'E' || ch === 'e') && sql[index + 1] === "'") {
    let i = index + 2;
    while (i < sql.length) {
      if (sql[i] === '\\') {
        i += 2;
        continue;
      }
      if (sql[i] === "'" && sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (sql[i] === "'") return i + 1;
      i += 1;
    }
    return sql.length;
  }
  if (ch === '"') {
    let i = index + 1;
    while (i < sql.length) {
      if (sql[i] === '"' && sql[i + 1] === '"') {
        i += 2;
        continue;
      }
      if (sql[i] === '"') return i + 1;
      i += 1;
    }
    return sql.length;
  }
  return null;
}

function findFunctionBodyRegions(sql: string): ScanRegion[] {
  const bodies: ScanRegion[] = [];
  let i = 0;
  while (i < sql.length) {
    const skipped = skipStringOrComment(sql, i);
    if (skipped != null) {
      i = skipped;
      continue;
    }
    const tag = readDollarTag(sql, i);
    if (tag) {
      const before = sql.slice(Math.max(0, i - 24), i);
      const isBody = /\bAS\s*$/i.test(before);
      const close = sql.indexOf(tag, i + tag.length);
      const end = close === -1 ? sql.length : close + tag.length;
      if (isBody) {
        bodies.push({ start: i + tag.length, end: close === -1 ? sql.length : close });
      }
      i = end;
      continue;
    }
    i += 1;
  }
  return bodies;
}

function protectedRegions(sql: string): ScanRegion[] {
  const bodies = findFunctionBodyRegions(sql);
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
    const tag = readDollarTag(sql, i);
    if (tag) {
      const start = i;
      const close = sql.indexOf(tag, i + tag.length);
      const end = close === -1 ? sql.length : close + tag.length;
      const body = bodies.find((region) => start >= region.start - tag.length && end <= region.end + tag.length);
      const isOuterBodyDelimiter =
        body != null && start === body.start - tag.length && (close === -1 ? sql.length : close) === body.end;
      if (!isOuterBodyDelimiter) {
        regions.push({ start, end });
      }
      i = isOuterBodyDelimiter ? start + tag.length : end;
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

function identEquals(ident: { value: string; quoted: boolean }, expected: string): boolean {
  return ident.quoted ? ident.value === expected : ident.value.toLowerCase() === expected;
}

function skipWhitespaceAndCommentsBackward(sql: string, index: number): number {
  let i = index;
  while (i > 0) {
    const ch = sql[i - 1];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      i -= 1;
      continue;
    }
    if (i >= 2 && sql[i - 2] === '*' && sql[i - 1] === '/') {
      i -= 2;
      let depth = 1;
      while (i > 0 && depth > 0) {
        if (i >= 2 && sql[i - 2] === '*' && sql[i - 1] === '/') {
          depth += 1;
          i -= 2;
          continue;
        }
        if (i >= 2 && sql[i - 2] === '/' && sql[i - 1] === '*') {
          depth -= 1;
          i -= 2;
          continue;
        }
        i -= 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function isCastArgument(sql: string, callStart: number): boolean {
  let i = skipWhitespaceAndCommentsBackward(sql, callStart);
  if (i === 0 || sql[i - 1] !== '(') return false;
  i = skipWhitespaceAndCommentsBackward(sql, i - 1);
  let start = i;
  while (start > 0 && isIdentCont(sql[start - 1] ?? '')) start -= 1;
  return sql.slice(start, i).toLowerCase() === 'cast';
}

function callAlreadyCast(sql: string, callStart: number, callEnd: number): boolean {
  let i = skipWhitespaceAndComments(sql, callEnd);
  while (sql[i] === ')') {
    i = skipWhitespaceAndComments(sql, i + 1);
  }
  if (sql[i] === ':' && sql[i + 1] === ':') return true;
  const asIdent = readUnquotedIdent(sql, i);
  return Boolean(asIdent && asIdent.value.toLowerCase() === 'as' && isCastArgument(sql, callStart));
}

function callHasNoArguments(sql: string, openParen: number): boolean {
  const after = skipWhitespaceAndComments(sql, openParen + 1);
  return sql[after] === ')';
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
    let cursor = skipWhitespaceAndComments(sql, ident.end);
    let schema: { value: string; quoted: boolean } | undefined;
    let func = ident;
    if (sql[cursor] === '.') {
      schema = ident;
      cursor = skipWhitespaceAndComments(sql, cursor + 1);
      const next = readIdent(sql, cursor);
      if (!next) {
        i = ident.end;
        continue;
      }
      func = next;
      cursor = skipWhitespaceAndComments(sql, next.end);
    }
    if (!identEquals(func, 'uid') || sql[cursor] !== '(' || !callHasNoArguments(sql, cursor)) {
      i = ident.end;
      continue;
    }
    if (schema !== undefined && !identEquals(schema, 'auth')) {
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
      alreadyCast: callAlreadyCast(sql, i, end),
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

export function extractSqlLiterals(sql: string): string[] {
  const regions = protectedRegions(sql);
  return regions
    .filter((region) => {
      const start = sql[region.start];
      return start === "'" || start === '$' || start === 'E' || start === 'e';
    })
    .map((region) => sql.slice(region.start, region.end));
}

export function literalContainsRewrittenAuthUid(sql: string): boolean {
  return extractSqlLiterals(sql).some((text) => /auth\.uid\(\)\s*::\s*uuid/i.test(text));
}

export function unexpectedRewrittenAuthUidLiterals(sourceSql: string, targetSql: string): boolean {
  const sourceLiterals = new Set(extractSqlLiterals(sourceSql));
  return extractSqlLiterals(targetSql).some(
    (text) => /auth\.uid\(\)\s*::\s*uuid/i.test(text) && !sourceLiterals.has(text),
  );
}

/**
 * True when a pg-auth target still has uncast auth.uid() calls that the source
 * needed rewritten. Already-cast source calls may deparse without the cast.
 */
export function targetAuthUidRewriteIncomplete(sourceSql: string, targetSql: string): boolean {
  const sourceCalls = findAuthUidCalls(sourceSql);
  const targetCalls = findAuthUidCalls(targetSql);
  if (sourceCalls.length === targetCalls.length) {
    return sourceCalls.some((call, index) => !call.alreadyCast && !targetCalls[index]?.alreadyCast);
  }
  const sourceNeeds = sourceCalls.filter((call) => !call.alreadyCast).length;
  const sourceAlreadyCast = sourceCalls.filter((call) => call.alreadyCast).length;
  const targetNeeds = targetCalls.filter((call) => !call.alreadyCast).length;
  return sourceNeeds > 0 && targetNeeds > sourceAlreadyCast;
}

export interface ForeignKeyRef {
  key: string;
  refSchema: string;
  refTable: string;
  columns: string[];
  refColumns: string[];
}

export function parseForeignKeyRef(sql: string): Omit<ForeignKeyRef, 'key'> | null {
  const match =
    /FOREIGN KEY\s*\(([^)]+)\)\s*REFERENCES\s+(?:(?:"([^"]+)"|([A-Za-z_][\w$]*))\.)?(?:"([^"]+)"|([A-Za-z_][\w$]*))\s*\(([^)]+)\)/i.exec(
      sql,
    );
  if (!match) return null;
  const split = (value: string) =>
    value
      .split(',')
      .map((part) => part.trim().replace(/^"|"$/g, '').toLowerCase())
      .filter(Boolean);
  return {
    refSchema: (match[2] || match[3] || 'public').toLowerCase(),
    refTable: (match[4] || match[5] || '').toLowerCase(),
    columns: split(match[1]),
    refColumns: split(match[6]),
  };
}

export function foreignKeyRefMatches(expected: Omit<ForeignKeyRef, 'key'>, actual: Omit<ForeignKeyRef, 'key'>): boolean {
  return (
    expected.refSchema === actual.refSchema &&
    expected.refTable === actual.refTable &&
    expected.columns.join(',') === actual.columns.join(',') &&
    expected.refColumns.join(',') === actual.refColumns.join(',')
  );
}
