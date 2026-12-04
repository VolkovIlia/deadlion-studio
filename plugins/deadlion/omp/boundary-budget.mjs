// Compare declarations only. Whether a cap can be met is the original gate's job.
const MAX_BYTES = 65536;
const MAX_MODULES = 512;
const MAX_NAME = 128;
const MAX_COMMENT = 8192;

function requireBudget(ok, message) {
  if (!ok) throw new Error(`boundary budget: ${message}`);
}

// The grammar has only two object levels; reject duplicate *decoded* keys and
// check integer spelling before JS can round a fraction away or underflow it.
function reader(bytes) {
  requireBudget(Buffer.isBuffer(bytes) && bytes.length <= MAX_BYTES, 'expected bounded bytes');
  const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  const token = /[\x20\t\n\r]*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|0|[1-9][0-9]*|[{},:]|$)/y;
  let offset = 0;
  function take() {
    token.lastIndex = offset;
    const match = token.exec(text);
    requireBudget(match, 'invalid JSON token');
    offset = token.lastIndex;
    return match[1];
  }
  function expect(symbol) {
    requireBudget(take() === symbol, 'unexpected JSON token');
  }
  return {take, expect};
}

function string(token, limit) {
  requireBudget(token.startsWith('"'), 'expected string');
  const value = JSON.parse(token);
  requireBudget(value.length <= limit && !/[\uD800-\uDFFF]/u.test(value), 'invalid string');
  return value;
}

function integer(token) {
  requireBudget(/^[0-9]/.test(token), 'expected unsigned integer');
  const n = Number(token);
  requireBudget(Number.isSafeInteger(n), 'integer out of range');
  return n;
}

function object(input, limit, readValue) {
  const entries = new Map();
  input.expect('{');
  for (;;) {
    const key = string(input.take(), MAX_NAME);
    requireBudget(key.length && !entries.has(key) && entries.size < limit, 'invalid or duplicate key');
    input.expect(':');
    entries.set(key, readValue(key));
    const separator = input.take();
    if (separator === '}') return entries;
    requireBudget(separator === ',', 'expected object separator');
  }
}

function parse(bytes) {
  const input = reader(bytes);
  const fields = object(input, 3, key => {
    if (key === 'modules') return object(input, MAX_MODULES, () => integer(input.take()));
    if (key === '_why') return string(input.take(), MAX_COMMENT);
    requireBudget(key === 'total', 'unknown field');
    return integer(input.take());
  });
  input.expect('');
  requireBudget(fields.has('_why') && fields.has('modules'), 'missing required field');
  const modules = fields.get('modules');
  let sum = 0;
  for (const count of modules.values()) sum += count;
  requireBudget(Number.isSafeInteger(sum), 'sum out of range');
  return {modules, sum, why: fields.get('_why'), total: fields.get('total')};
}

export async function boundaryBudgetProof(beforeBytes, afterBytes) {
  const before = parse(beforeBytes);
  const after = parse(afterBytes);
  requireBudget(before.why === after.why, 'comment changed');
  requireBudget(before.modules.size === after.modules.size, 'module set changed');
  const changedModules = [];
  for (const [module, cap] of before.modules) {
    requireBudget(after.modules.has(module), 'module set changed');
    const next = after.modules.get(module);
    requireBudget(next <= cap, 'module cap increased');
    if (next < cap) changedModules.push({module, before: cap, after: next});
  }
  if (after.total !== undefined) {
    requireBudget(before.total !== undefined, 'total introduced');
    // Some historical totals are stale. A bind compares the baseline to itself;
    // only that unchanged declaration may retain a stale total.
    const untouched = !changedModules.length && after.total === before.total;
    requireBudget(untouched || after.total === after.sum, 'incorrect retained total');
  }
  changedModules.sort((a, b) => a.module < b.module ? -1 : 1);
  return {beforeBudgetTotal: before.sum, afterBudgetTotal: after.sum,
    removedDerivedTotal: before.total !== undefined && after.total === undefined, changedModules};
}
