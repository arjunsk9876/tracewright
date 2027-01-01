import { summarize } from './store.js';
import { totalTokens } from './usage.js';

const key = (s) => `${s.kind}:${s.name}`;
const same = (x, y) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
const tokens = (s) => totalTokens(s?.usage);
const dur = (s) => (s?.end ? s.end - s.start : 0);

// Fields a model API fills in anew on every call. They say nothing about what the model did.
const PER_CALL = new Set(['id', 'created', 'created_at', 'system_fingerprint', 'signature', 'encrypted_content', 'usage', 'tool_call_id', 'tool_use_id', 'call_id', 'item_id',
  'toolCallId', 'providerMetadata', 'responseId', 'usageMetadata', 'thoughtSignature']);
function essence(v) {
  if (Array.isArray(v)) return v.map(essence);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !PER_CALL.has(k)).map(([k, x]) => [k, essence(x)]));
}

function compare(a, b) {
  const changes = [];
  const sameIn = a.kind === 'llm' ? (x, y) => same(essence(x), essence(y)) : same;
  if (!sameIn(a.input, b.input)) changes.push('input');
  if (!sameIn(a.output, b.output)) changes.push('output');
  if (a.status !== b.status) changes.push('status');
  else if (!same(a.error, b.error)) changes.push('error');
  return changes;
}

/**
 * Align two runs span-by-span (LCS on kind:name) and report what changed.
 * Row status: same | changed | added (only in b) | removed (only in a).
 */
export function diffRuns(a, b) {
  const A = a.spans;
  const B = b.spans;
  const n = A.length;
  const m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = key(A[i]) === key(B[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const rows = [];
  const push = (sa, sb) => {
    if (sa && sb) {
      const changes = compare(sa, sb);
      rows.push({
        status: changes.length ? 'changed' : 'same',
        a: sa,
        b: sb,
        changes,
        dDuration: dur(sb) - dur(sa),
        dTokens: tokens(sb) - tokens(sa),
        dCost: (sb.cost ?? 0) - (sa.cost ?? 0),
      });
    } else if (sa) {
      rows.push({ status: 'removed', a: sa, b: null, changes: [], dDuration: -dur(sa), dTokens: -tokens(sa), dCost: -(sa.cost ?? 0) });
    } else {
      rows.push({ status: 'added', a: null, b: sb, changes: [], dDuration: dur(sb), dTokens: tokens(sb), dCost: sb.cost ?? 0 });
    }
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (key(A[i]) === key(B[j])) push(A[i++], B[j++]);
    else if (dp[i + 1][j] >= dp[i][j + 1]) push(A[i++], null);
    else push(null, B[j++]);
  }
  while (i < n) push(A[i++], null);
  while (j < m) push(null, B[j++]);

  return {
    rows,
    firstDivergence: rows.findIndex((r) => r.status !== 'same'),
    totals: { a: summarize(a), b: summarize(b) },
  };
}
