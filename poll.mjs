// poll.mjs — samples the Unicity mainnet gateway and appends one record to data.json.
// Runs headless in GitHub Actions. Node 20+ (uses the built-in global fetch).
//
// Primary source: GET /network/status?recent=N — the gateway's own status feed.
// It returns commitments.total (certified states SINCE GENESIS, network-wide) in a
// single cheap GET, plus each shard's status and recent rounds (height etc.).
// Fallback: if a gateway doesn't serve /network/status (404), poll get_block per
// shard for heights (no genesis total available that way).

import { readFile, writeFile } from 'node:fs/promises';

const GATEWAY = 'https://gateway.mainnet.unicity.network';
const SHARDS = ['00', '01', '10', '11']; // bftShardPrefixes, from the gateway config
const RECENT = 12; // recent rounds per shard to pull from the status feed
const DATA_FILE = new URL('./data.json', import.meta.url);
const MAX_HISTORY = 40000;

// A non-negative safe integer from a JSON number or decimal string, else null.
function toCount(v) {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function latestRound(rounds) {
  let best = null;
  for (const r of Array.isArray(rounds) ? rounds : []) {
    const idx = toCount(r.index);
    if (idx === null) continue;
    if (!best || idx > best.index) {
      best = {
        index: idx,
        createdAt: toCount(r.createdAt) ?? 0,
        commitments: toCount(r.totalCommitments) ?? 0,
        rootHash: typeof r.rootHash === 'string' ? r.rootHash : '',
      };
    }
  }
  return best;
}

// --- primary: the gateway status feed ---
async function getNetworkStatus() {
  const res = await fetch(`${GATEWAY}/network/status?recent=${RECENT}`, { headers: { accept: 'application/json' } });
  if (res.status === 404) return null; // gateway doesn't serve it; use fallback
  if (!res.ok) throw new Error(`/network/status HTTP ${res.status}`);
  const b = await res.json();
  if (!b || b.version !== 1 || !Array.isArray(b.shards)) throw new Error('/network/status: not a v1 payload');

  const shards = {};
  for (const raw of b.shards) {
    const id = String(raw.shardId ?? '');
    const best = latestRound(raw.rounds);
    shards[id] = best
      ? { shard: id, status: raw.status || 'unknown', ...best }
      : { shard: id, status: raw.status || 'unknown', error: 'no rounds reported' };
  }
  const c = b.commitments && typeof b.commitments === 'object' ? b.commitments : null;
  return {
    source: 'network/status',
    generatedAt: toCount(b.generatedAt) ?? Date.now(),
    commitmentsTotal: c ? toCount(c.total) : null,
    shardsReporting: c ? toCount(c.shardsReporting) ?? 0 : 0,
    shardCount: c ? toCount(c.shardCount) ?? SHARDS.length : SHARDS.length,
    shards,
  };
}

// --- fallback: one get_block(latest) per shard (no genesis total) ---
async function getLatestBlock(shard, id) {
  const res = await fetch(`${GATEWAY}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'get_block', params: { blockNumber: 'latest', shardId: shard } }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(JSON.stringify(j.error));
  const bl = (j.result && j.result.block) || {};
  return {
    shard,
    status: 'ok',
    index: toCount(bl.index) ?? NaN,
    createdAt: toCount(bl.createdAt) ?? 0,
    commitments: toCount(j.result && j.result.totalCommitments) ?? 0,
    rootHash: bl.rootHash || '',
  };
}

async function viaFallback() {
  const shards = {};
  for (let i = 0; i < SHARDS.length; i++) {
    const s = SHARDS[i];
    try {
      shards[s] = await getLatestBlock(s, i + 1);
    } catch (e) {
      shards[s] = { shard: s, status: 'unreachable', error: String((e && e.message) || e) };
    }
  }
  return { source: 'get_block', generatedAt: Date.now(), commitmentsTotal: null, shardsReporting: 0, shardCount: SHARDS.length, shards };
}

async function main() {
  const now = Date.now();
  let snap;
  try {
    snap = await getNetworkStatus();
  } catch (e) {
    console.error('network/status failed, falling back:', (e && e.message) || e);
    snap = null;
  }
  if (!snap) snap = await viaFallback();

  const order = SHARDS.filter((s) => snap.shards[s]).concat(Object.keys(snap.shards).filter((s) => !SHARDS.includes(s)));
  let healthy = 0;
  for (const s of order) {
    const r = snap.shards[s];
    if (r && Number.isFinite(r.index)) healthy++;
  }

  let data;
  try {
    data = JSON.parse(await readFile(DATA_FILE, 'utf8'));
  } catch {
    data = { history: [] };
  }
  if (!Array.isArray(data.history)) data.history = [];

  // Genesis total is monotonic: never record a value below the last one we stored,
  // and carry the last known forward if this poll didn't get a count.
  const lastTotal = data.latest && Number.isFinite(data.latest.commitmentsTotal) ? data.latest.commitmentsTotal : null;
  let total = snap.commitmentsTotal;
  if (total === null && lastTotal !== null) total = lastTotal;
  if (total !== null && lastTotal !== null && total < lastTotal) total = lastTotal;

  const rec = { t: now, total: total === null ? null : total };
  for (const s of order) {
    const r = snap.shards[s];
    rec[s] = r && Number.isFinite(r.index) ? [r.index, r.commitments] : null;
  }
  data.history.push(rec);
  if (data.history.length > MAX_HISTORY) data.history = data.history.slice(-MAX_HISTORY);

  data.latest = {
    t: now,
    source: snap.source,
    commitmentsTotal: total,
    shardsReporting: snap.shardsReporting,
    shardCount: snap.shardCount,
    healthy,
    shards: snap.shards,
    generatedAt: snap.generatedAt,
  };
  data.shardOrder = order;
  data.gateway = GATEWAY + '/';

  await writeFile(DATA_FILE, JSON.stringify(data));
  console.log(`polled ${new Date(now).toISOString()} via ${snap.source} — ${healthy}/${order.length} shards, commitments ${total === null ? 'n/a' : total}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
