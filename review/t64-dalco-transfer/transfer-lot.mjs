#!/usr/bin/env node
/** REVIEW CANDIDATE ONLY. Never executed or imported during authoring.
 * Reference: Admin 182993aa4195fbdc45bf367ddd6d2da3918bb12c.
 * Requires Node >=20 and mongodb 6.20.x in an independently reviewed environment.
 * There is deliberately NO working apply fence: all --apply invocations HOLD.
 */
import { MongoClient, BSON, ObjectId } from 'mongodb';
import fs from 'node:fs/promises';
import { constants as F } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const ROOTS = Object.freeze({
  'DIC-410': 'DIC', 'DIC-413': 'DIC', 'WAS-061': 'W ABDULSALAM MECH',
});
const DESTINATION = 'DALCO VENTURES';
const DONORS = ['DAL-414', 'DAL-415'];
const MODES = ['paytWebhook', 'monthlyWebhook'];
const DECODE = Object.freeze({
  promoteValues: false, promoteLongs: false, promoteBuffers: false,
  bsonRegExp: true, enableUtf8Validation: true,
});
const WRITE = Object.freeze({ w: 'majority', j: true, wtimeoutMS: 15000 });
const MAX_DATE = 8640000000000000;
const SIMPLE = Object.freeze({ locale: 'simple' });
const LIMITS = Object.freeze({ companies: 10000, bytes: 64 * 1024 * 1024, maxTimeMS: 15000 });
class Stop extends Error { constructor(code) { super(code); this.code = code; } }
const need = (condition, code) => { if (!condition) throw new Stop(code); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(BSON.serialize(value));
const decode = bytes => BSON.deserialize(bytes, DECODE);
const same = (a, b) => Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b);
const valueBytes = value => encode({ value });
const codeOf = row => typeof row?.lotCode === 'string' ? row.lotCode.trim().toUpperCase() : '';
function selectorEligible(row) {
  for (const flag of ['active', 'isActive']) {
    if (Object.hasOwn(row, flag)) {
      need(typeof row[flag] === 'boolean', 'HOLD_SELECTOR_FLAG_TYPE');
      need(row[flag] !== false, 'HOLD_SELECTOR_INELIGIBLE');
    }
  }
  // Deployed selector semantics: both absent is eligible, not proof of a flag.
}
const idKey = doc => valueBytes(doc._id).toString('hex');
const asBytes = value => {
  need(value instanceof BSON.Binary && value.sub_type === 0, 'HOLD_RECORD_BINARY');
  return Buffer.from(value.value());
};
function exactDecode(bytes) {
  const doc = decode(bytes);
  // Reject every BSON case that cannot be reproduced byte-for-byte, rather than
  // silently promoting numbers, dropping unknown fields, reordering keys, etc.
  need(same(encode(doc), bytes), 'HOLD_BSON_ROUNDTRIP');
  return doc;
}
function parseArgs(argv) {
  const out = { apply: false, inverse: false, inspect: false };
  const names = { '--lot': 'lot', '--identities': 'identities', '--state-dir': 'stateDir' };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    need(!seen.has(key), 'HOLD_ARGUMENTS'); seen.add(key);
    if (key === '--apply' || key === '--inverse' || key === '--inspect') out[key.slice(2)] = true;
    else {
      need(Object.hasOwn(names, key) && i + 1 < argv.length, 'HOLD_ARGUMENTS');
      out[names[key]] = argv[++i];
    }
  }
  need(Object.hasOwn(ROOTS, out.lot), 'HOLD_ALLOWLIST');
  need(typeof out.identities === 'string' && typeof out.stateDir === 'string', 'HOLD_ARGUMENTS');
  need(!(out.apply && out.inspect), 'HOLD_ARGUMENTS');
  for (const p of [out.identities, out.stateDir]) need(path.isAbsolute(p) && path.normalize(p) === p, 'HOLD_PATH');
  out.direction = out.inverse ? 'inverse' : 'forward';
  return out;
}
async function privatePath(p, directory) {
  const stat = await fs.lstat(p);
  need(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile()), 'HOLD_PRIVATE_PATH');
  need(stat.uid === process.getuid() && (stat.mode & 0o777) === (directory ? 0o700 : 0o600), 'HOLD_PRIVATE_MODE');
  need(await fs.realpath(p) === p, 'HOLD_SYMLINK_PATH');
  if (!directory) need(stat.nlink === 1, 'HOLD_PRIVATE_LINKS');
}
async function readPrivate(p) {
  await privatePath(p, false);
  const handle = await fs.open(p, F.O_RDONLY | F.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    need(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && stat.nlink === 1,
      'HOLD_PRIVATE_MODE');
    need(stat.size <= 64 * 1024 * 1024, 'HOLD_RECORD_SIZE');
    return await handle.readFile();
  } finally { await handle.close(); }
}
async function syncDirectory(p) {
  const handle = await fs.open(p, F.O_RDONLY | F.O_DIRECTORY | F.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}
async function createDurable(p, bytes) {
  const handle = await fs.open(p, F.O_WRONLY | F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  await syncDirectory(path.dirname(p));
}
async function checkpoint(journal, phase) {
  await privatePath(journal, false);
  const handle = await fs.open(journal, F.O_WRONLY | F.O_APPEND | F.O_NOFOLLOW);
  try { await handle.writeFile(`${phase}\n`); await handle.sync(); } finally { await handle.close(); }
}
async function lockLot(o) {
  const p = path.join(o.stateDir, `${o.lot}.lock`); // Same namespace for BOTH directions.
  await fs.mkdir(p, { mode: 0o700 }); // EEXIST is a HOLD; never auto-break a lock.
  await syncDirectory(o.stateDir);
  return p;
}

/** SAFETY BOUNDARY. A boolean, environment variable, operator assertion, lockfile,
 * maintenance banner, replica set, or MongoDB transaction is NOT this proof.
 * Replace this function ONLY after independent review of an owner-controlled,
 * positive external fence. It must cover the ENTIRE writer/arrival population:
 * Admin, mobile/field arrivals, schedulers, webhook/billing workers, caches and
 * queued/in-flight work, direct DB clients and every other possible lot holder.
 * It must drain previous work, prevent new work, provide an exclusive global
 * target-lot token across hosts/dirs/directions, and stay effective through both
 * writes, postchecks, durable checkpoint, and any quarantine/reconciliation.
 * Return { assertHeld: async () => {...}, release: async () => {...} } only after
 * real evidence. assertHeld must throw on any uncertainty. Expiry alone cannot
 * make TOCTOU safe: the external mechanism itself must keep all writers fenced.
 * There is intentionally no --force, --fenced, lease-file or URL input bypass.
 */
async function acquireOwnerFence() {
  throw new Stop('HOLD_OWNER_FENCE_UNIMPLEMENTED');
}

function connectionUri(database) {
  // Trusted clean process only. These can inject code, debug output, trust roots,
  // proxies or driver logging before/around the application privacy boundary.
  for (const name of Object.keys(process.env)) {
    need(!/^(NODE_OPTIONS|NODE_DEBUG|NODE_DEBUG_NATIVE|NODE_EXTRA_CA_CERTS|SSLKEYLOGFILE|SSL_CERT_FILE|SSL_CERT_DIR|OPENSSL_CONF|LD_PRELOAD|LD_LIBRARY_PATH|DEBUG)$/i.test(name) &&
      !/^MONGODB_LOG_/i.test(name) && !/^(https?|all)_proxy$/i.test(name), 'HOLD_PROCESS_ENVIRONMENT');
  }
  const uri = process.env.MONGODB_URI;
  need(typeof uri === 'string' && uri.length > 0 && uri.length <= 8192 &&
    !/[\u0000-\u0020\u007f\\]/.test(uri), 'HOLD_CONNECTION_CONFIGURATION');
  // Single direct standalone endpoint only: no SRV/DNS discovery, extra hosts,
  // Unix sockets, URI certificate paths, proxy settings or arbitrary options.
  const match = /^mongodb:\/\/(?:[^@/?#]+@)?(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.-]+):([0-9]{1,5})\/([A-Za-z0-9_-]+)(?:\?([^#]+))?$/.exec(uri);
  need(match && match[3] === database && Number(match[2]) > 0 && Number(match[2]) <= 65535,
    'HOLD_CONNECTION_CONFIGURATION');
  const allowed = new Set(['authSource', 'authMechanism', 'directConnection', 'tls']);
  const query = new URLSearchParams(match[4] ?? '');
  const seen = new Set();
  for (const [key, value] of query) {
    need(allowed.has(key) && !seen.has(key), 'HOLD_CONNECTION_OPTION'); seen.add(key);
    if (key === 'authSource') need(/^[A-Za-z0-9_-]{1,63}$/.test(value), 'HOLD_CONNECTION_OPTION');
    if (key === 'authMechanism') need(value === 'SCRAM-SHA-256', 'HOLD_CONNECTION_OPTION');
    if (key === 'directConnection') need(value === 'true', 'HOLD_CONNECTION_OPTION');
    if (key === 'tls') need(value === 'true' || value === 'false', 'HOLD_CONNECTION_OPTION');
  }
  const loopback = match[1] === '127.0.0.1' || match[1] === '[::1]';
  need(loopback || query.get('tls') === 'true', 'HOLD_REMOTE_TLS_REQUIRED');
  return uri;
}

async function readIdentities(o) {
  const manifest = JSON.parse((await readPrivate(o.identities)).toString('utf8'));
  need(Object.keys(manifest).sort().join(',') === 'database,destination,routeOriginSha256,source', 'HOLD_IDENTITIES');
  need(typeof manifest.database === 'string' && /^[A-Za-z0-9_-]{1,63}$/.test(manifest.database), 'HOLD_DATABASE');
  need(typeof manifest.routeOriginSha256 === 'string' && /^[a-f0-9]{64}$/.test(manifest.routeOriginSha256), 'HOLD_ROUTE_ORIGIN');
  for (const [key, expectedName] of [['source', ROOTS[o.lot]], ['destination', DESTINATION]]) {
    const identity = manifest[key];
    need(identity && Object.keys(identity).sort().join(',') === 'companyId,companyName,idHex', 'HOLD_IDENTITIES');
    need(typeof identity.idHex === 'string' && /^[a-f0-9]{24}$/.test(identity.idHex), 'HOLD_IDENTITIES');
    need(typeof identity.companyId === 'string' && identity.companyId.trim() === identity.companyId && identity.companyId.length > 0,
      'HOLD_IDENTITIES');
    need(identity.companyName === expectedName, 'HOLD_IDENTITIES');
  }
  need(manifest.source.idHex !== manifest.destination.idHex &&
    manifest.source.companyId !== manifest.destination.companyId, 'HOLD_IDENTITIES');
  return manifest;
}
async function snapshot(collection) {
  // NO active filter: inactive companies count as holders too. No projection.
  const result = new Map();
  let totalBytes = 0;
  for await (const raw of collection.find({}, {
    raw: true, readPreference: 'primary', batchSize: 25, maxTimeMS: LIMITS.maxTimeMS,
    limit: LIMITS.companies + 1, collation: SIMPLE,
  })) {
    need(Buffer.isBuffer(raw), 'HOLD_RAW_DRIVER');
    totalBytes += raw.length;
    need(result.size < LIMITS.companies && totalBytes <= LIMITS.bytes, 'HOLD_SNAPSHOT_LIMIT');
    const bytes = Buffer.from(raw); // Copy driver-owned memory.
    const doc = decode(bytes);
    need(doc._id !== undefined && !result.has(idKey(doc)), 'HOLD_GLOBAL_ID');
    need(Array.isArray(doc.operationalLots), 'HOLD_GLOBAL_SCHEMA');
    for (const row of doc.operationalLots) need(row && typeof row.lotCode === 'string' && codeOf(row), 'HOLD_GLOBAL_SCHEMA');
    result.set(idKey(doc), { bytes, doc });
  }
  return result;
}
function occurrences(snap, code) {
  const found = [];
  for (const [key, item] of snap) {
    item.doc.operationalLots.forEach((row, position) => {
      if (codeOf(row) === code) found.push({ key, row, position });
    });
  }
  return found;
}
function identity(snap, expected) {
  const rows = [...snap.values()].filter(({ doc }) =>
    doc.companyName === expected.companyName || doc.companyId === expected.companyId ||
    same(valueBytes(doc._id), valueBytes(new ObjectId(expected.idHex))));
  need(rows.length === 1, 'HOLD_IDENTITY_AMBIGUOUS');
  const item = rows[0], doc = item.doc;
  need(doc._id instanceof ObjectId && doc._id.toHexString() === expected.idHex &&
    doc.companyName === expected.companyName && doc.companyId === expected.companyId, 'HOLD_IDENTITY_MISMATCH');
  need(typeof doc.active === 'boolean' && doc.updatedAt instanceof Date &&
    Number.isSafeInteger(doc.updatedAt.getTime()), 'HOLD_IDENTITY_SCHEMA');
  exactDecode(item.bytes);
  return { ...item, key: idKey(doc) };
}
function canonicalRoute(value, manifest, mode) {
  need(typeof value === 'string' && value === value.trim() && value.length < 4096 &&
    !/[\u0000-\u0020\u007f]/.test(value), 'HOLD_ROUTE_FORMAT');
  let u;
  try { u = new URL(value); } catch { throw new Stop('HOLD_ROUTE_FORMAT'); }
  need(u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash,
    'HOLD_ROUTE_FORMAT');
  const route = mode === 'paytWebhook'
    ? /^\/survey\/SPL_[A-Za-z0-9]+\/SPL_[A-Za-z0-9]+\/?$/
    : /^\/survey\/monthly\/SPL_[A-Za-z0-9]+\/SPL_[A-Za-z0-9]+\/?$/;
  need(MODES.includes(mode) && route.test(u.pathname), 'HOLD_ROUTE_FORMAT');
  // Validate the original spelling too: URL must not hide dot-segment repair,
  // backslashes, encoded path separators, or extra URL components. Never rewrite.
  const rawShape = mode === 'paytWebhook'
    ? /^https:\/\/[^/?#\\]+\/survey\/SPL_[A-Za-z0-9]+\/SPL_[A-Za-z0-9]+\/?\?token=[^&#]+$/
    : /^https:\/\/[^/?#\\]+\/survey\/monthly\/SPL_[A-Za-z0-9]+\/SPL_[A-Za-z0-9]+\/?\?token=[^&#]+$/;
  need(rawShape.test(value), 'HOLD_ROUTE_FORMAT');
  const keys = [...u.searchParams.keys()], token = u.searchParams.get('token');
  need(keys.length === 1 && keys[0] === 'token' && token &&
    !/[\u0000-\u0020\u007f]/.test(token), 'HOLD_ROUTE_FORMAT');
  need(hash(Buffer.from(u.origin, 'utf8')) === manifest.routeOriginSha256, 'HOLD_ROUTE_ORIGIN');
  // Validation only: never return a normalized URL, resolve DNS, or make a request.
}
function parties(snap, manifest) {
  const source = identity(snap, manifest.source), destination = identity(snap, manifest.destination);
  need(source.doc.active === true, 'HOLD_SOURCE_INACTIVE');
  need(destination.doc.active === true, 'HOLD_DESTINATION_INACTIVE');
  const donors = DONORS.map(code => {
    const found = occurrences(snap, code);
    need(found.length === 1 && found[0].key === destination.key && found[0].row.lotCode === code, 'HOLD_DONOR_UNIQUE');
    selectorEligible(found[0].row);
    return found[0].row;
  });
  for (const mode of MODES) {
    for (const donor of donors) canonicalRoute(donor[mode], manifest, mode);
    need(donors[0][mode] === donors[1][mode], 'HOLD_DONOR_DISAGREEMENT');
  }
  return { source, destination, donor: donors[0] };
}
function changeArray(item, lots, when) {
  const doc = exactDecode(item.bytes);
  doc.operationalLots = lots;
  doc.updatedAt = when;
  return encode(doc);
}
function times(a, b) {
  const n = Math.max(Date.now(), a.doc.updatedAt.getTime() + 1, b.doc.updatedAt.getTime() + 1);
  need(Number.isSafeInteger(n) && n + 1 <= MAX_DATE, 'HOLD_TIMESTAMP_RANGE');
  return [new Date(n), new Date(n + 1)];
}
function assertSnapshots(actual, before, replacements = new Map()) {
  need(actual.size === before.size, 'HOLD_GLOBAL_POSTCHECK');
  for (const [key, old] of before) {
    need(actual.has(key) && same(actual.get(key).bytes, replacements.get(key) ?? old.bytes), 'HOLD_BYTE_POSTCHECK');
  }
  // Whole-document raw-byte equality is stronger than untouched array equality:
  // unrelated rows/arrays, order, BSON numeric types and metadata must all match.
}
function assertHolders(snap, lot, expectations) {
  const found = occurrences(snap, lot);
  need(found.length === expectations.length && expectations.every(key =>
    found.filter(hit => hit.key === key && hit.row.lotCode === lot).length === 1), 'HOLD_GLOBAL_HOLDERS');
}
function planForward(snap, manifest, o) {
  const { source, destination, donor } = parties(snap, manifest);
  assertHolders(snap, o.lot, [source.key]);
  const hit = occurrences(snap, o.lot)[0], row = hit.row;
  selectorEligible(row);
  need(typeof row.lotName === 'string' && row.lotName.trim(), 'HOLD_LOT_NAME');
  for (const mode of MODES) canonicalRoute(row[mode], manifest, mode);
  // Preserve field insertion order and every unknown field. Replace ONLY routes.
  const moved = decode(valueBytes(row)).value;
  for (const mode of MODES) moved[mode] = donor[mode];
  for (const key of Object.keys(row)) {
    if (!MODES.includes(key)) need(same(valueBytes(row[key]), valueBytes(moved[key])), 'HOLD_LOT_COPY');
  }
  need(Object.keys(row).join('\0') === Object.keys(moved).join('\0'), 'HOLD_LOT_COPY');
  const [addTime, removeTime] = times(source, destination);
  const added = changeArray(destination, [...destination.doc.operationalLots, moved], addTime);
  const removed = changeArray(source, source.doc.operationalLots.filter((_, i) => i !== hit.position), removeTime);
  return {
    add: destination, remove: source, added, removed, inserted: moved,
    position: destination.doc.operationalLots.length, originalPosition: hit.position,
  };
}
function recordPath(o, direction = o.direction) { return path.join(o.stateDir, `${o.lot}.${direction}.bson`); }
function journalPath(o, direction = o.direction) { return path.join(o.stateDir, `${o.lot}.${direction}.journal`); }
async function loadRecord(o, direction) {
  const bytes = await readPrivate(recordPath(o, direction));
  const record = decode(bytes);
  need(record.version === '1' && record.lot === o.lot && record.direction === direction &&
    record.reference === '182993aa4195fbdc45bf367ddd6d2da3918bb12c', 'HOLD_RECORD_IDENTITY');
  for (const key of ['addBefore', 'removeBefore', 'addAfter', 'removeAfter']) exactDecode(asBytes(record[key]));
  return { record, bytes };
}
function planInverse(snap, manifest, o, forward) {
  const { source, destination, donor } = parties(snap, manifest);
  need(forward.manifestHash === hash(valueBytes(manifest)), 'HOLD_PREIMAGE_IDENTITY');
  const original = exactDecode(asBytes(forward.removeBefore));
  const forwardSourceAfter = exactDecode(asBytes(forward.removeAfter));
  const forwardDalcoAfter = exactDecode(asBytes(forward.addAfter));
  need(same(valueBytes(original._id), valueBytes(source.doc._id)) &&
    same(valueBytes(forwardDalcoAfter._id), valueBytes(destination.doc._id)), 'HOLD_PREIMAGE_IDENTITY');
  // Conservative inverse: refuse intervening array edits, even to unrelated lots.
  // Current non-array company metadata is retained, never restored wholesale.
  need(same(valueBytes(source.doc.operationalLots), valueBytes(forwardSourceAfter.operationalLots)) &&
    same(valueBytes(destination.doc.operationalLots), valueBytes(forwardDalcoAfter.operationalLots)), 'HOLD_INVERSE_ARRAY_DRIFT');
  assertHolders(snap, o.lot, [destination.key]);
  const pos = Number(forward.originalPosition), originalRow = original.operationalLots[pos];
  need(Number.isSafeInteger(pos) && pos >= 0 && pos <= source.doc.operationalLots.length &&
    originalRow?.lotCode === o.lot, 'HOLD_PREIMAGE_POSITION');
  const current = occurrences(snap, o.lot)[0].row;
  selectorEligible(originalRow);
  selectorEligible(current);
  const expectedMoved = decode(valueBytes(originalRow)).value;
  for (const mode of MODES) {
    canonicalRoute(originalRow[mode], manifest, mode);
    expectedMoved[mode] = donor[mode];
  }
  need(same(valueBytes(current), valueBytes(expectedMoved)), 'HOLD_INVERSE_LOT_DRIFT');
  const restored = [...source.doc.operationalLots]; restored.splice(pos, 0, originalRow);
  const [addTime, removeTime] = times(source, destination);
  return {
    add: source, remove: destination,
    added: changeArray(source, restored, addTime),
    removed: changeArray(destination, destination.doc.operationalLots.filter(row => codeOf(row) !== o.lot), removeTime),
    inserted: originalRow, position: pos, originalPosition: pos,
  };
}
function guard(item) {
  // $literal avoids treating stored dollar-prefixed values as expressions.
  // BSON numeric equality in Mongo is not byte equality: the external fence,
  // raw re-read and byte postcheck remain mandatory, not replaced by this CAS.
  return { _id: item.doc._id, $expr: { $eq: ['$$ROOT', { $literal: item.doc }] } };
}
function makeRecord(o, manifest, baseline, plan, forwardHash) {
  return encode({
    version: '1', reference: '182993aa4195fbdc45bf367ddd6d2da3918bb12c',
    lot: o.lot, direction: o.direction, manifestHash: hash(valueBytes(manifest)),
    originalPosition: String(plan.originalPosition), forwardHash: forwardHash ?? '',
    addBefore: new BSON.Binary(plan.add.bytes), removeBefore: new BSON.Binary(plan.remove.bytes),
    addAfter: new BSON.Binary(plan.added), removeAfter: new BSON.Binary(plan.removed),
    // Private cryptographic witnesses, not additional full-company backups.
    witnesses: [...baseline].map(([key, item]) => ({ key, digest: hash(item.bytes) })),
  });
}
function classify(snap, record) {
  const addBefore = asBytes(record.addBefore), removeBefore = asBytes(record.removeBefore);
  const addAfter = asBytes(record.addAfter), removeAfter = asBytes(record.removeAfter);
  const addKey = idKey(decode(addBefore)), removeKey = idKey(decode(removeBefore));
  const witnesses = record.witnesses;
  if (!Array.isArray(witnesses) || snap.size !== witnesses.length ||
    new Set(witnesses.map(w => w.key)).size !== witnesses.length) return 'QUARANTINE_UNKNOWN';
  for (const w of witnesses) {
    if (!snap.has(w.key)) return 'QUARANTINE_UNKNOWN';
    if (w.key !== addKey && w.key !== removeKey && hash(snap.get(w.key).bytes) !== w.digest) return 'QUARANTINE_UNKNOWN';
  }
  const a = snap.get(addKey)?.bytes, r = snap.get(removeKey)?.bytes;
  if (same(a, addBefore) && same(r, removeBefore)) return 'QUARANTINE_EXACT_BEFORE';
  if (same(a, addAfter) && same(r, removeBefore)) return 'QUARANTINE_EXACT_ADD_ONLY';
  if (same(a, addAfter) && same(r, removeAfter)) return 'QUARANTINE_EXACT_COMPLETE';
  return 'QUARANTINE_UNKNOWN';
}
async function inspect(collection, o, manifest) {
  const { record } = await loadRecord(o, o.direction);
  need(record.manifestHash === hash(valueBytes(manifest)), 'HOLD_PREIMAGE_IDENTITY');
  const first = await snapshot(collection), second = await snapshot(collection);
  assertSnapshots(second, first);
  // Advisory only. No fence, no mutation, no automatic recovery or lock removal.
  console.log(classify(second, record));
}
async function mutate(collection, o, fence, manifest, baseline, plan, recordBytes) {
  const journal = journalPath(o);
  await createDurable(recordPath(o), recordBytes); // O_EXCL; fsync before ANY DB write.
  await createDurable(journal, Buffer.from('PREIMAGES_DURABLE\n'));
  await fence.assertHeld();
  assertSnapshots(await snapshot(collection), baseline);
  await checkpoint(journal, 'ADD_INTENT');
  await fence.assertHeld();
  const addDoc = decode(plan.added);
  const addResult = await collection.updateOne(guard(plan.add), {
    $push: { operationalLots: { $each: [plan.inserted], $position: plan.position } },
    $set: { updatedAt: addDoc.updatedAt },
  }, { writeConcern: WRITE, upsert: false, collation: SIMPLE, maxTimeMS: LIMITS.maxTimeMS });
  need(addResult.acknowledged && addResult.matchedCount === 1 && addResult.modifiedCount === 1, 'QUARANTINE_ADD_RESULT');
  await fence.assertHeld();
  const middle = await snapshot(collection);
  assertSnapshots(middle, baseline, new Map([[plan.add.key, plan.added]]));
  assertHolders(middle, o.lot, [plan.add.key, plan.remove.key]);
  await checkpoint(journal, 'ADD_POSTCHECKED');
  await checkpoint(journal, 'REMOVE_INTENT');
  await fence.assertHeld();
  // Exactly one target was established before $pull. No other row is eligible.
  const removeResult = await collection.updateOne(guard(plan.remove), {
    $pull: { operationalLots: { lotCode: o.lot } },
    $set: { updatedAt: decode(plan.removed).updatedAt },
  }, { writeConcern: WRITE, upsert: false, collation: SIMPLE, maxTimeMS: LIMITS.maxTimeMS });
  need(removeResult.acknowledged && removeResult.matchedCount === 1 && removeResult.modifiedCount === 1,
    'QUARANTINE_REMOVE_RESULT');
  await fence.assertHeld();
  const final = await snapshot(collection);
  assertSnapshots(final, baseline, new Map([[plan.add.key, plan.added], [plan.remove.key, plan.removed]]));
  assertHolders(final, o.lot, [plan.add.key]);
  parties(final, manifest); // Dalco stays active, donors and identities stay valid.
  await checkpoint(journal, 'COMPLETE_POSTCHECKED');
  await fence.assertHeld();
}
async function main() {
  process.umask(0o077);
  const o = parseArgs(process.argv.slice(2));
  // Fail before any filesystem lock, credential read, or connection. The hook
  // currently always throws; all apply code below remains deliberately unreachable.
  const ownerFence = o.apply ? await acquireOwnerFence() : undefined;
  await privatePath(o.stateDir, true);
  const manifest = await readIdentities(o);
  const uri = connectionUri(manifest.database);
  let client, lock, fence;
  let complete = false;
  try {
    if (o.apply) {
      fence = ownerFence;
      lock = await lockLot(o);
      await fence.assertHeld();
    }
    client = new MongoClient(uri, {
      retryWrites: false, retryReads: false, readPreference: 'primary',
      serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000, socketTimeoutMS: 20000,
      monitorCommands: false, appName: 'owner-reviewed-single-lot-transfer',
      directConnection: true, maxPoolSize: 1, minPoolSize: 0,
      mongodbLogComponentSeverities: { default: 'off' },
      mongodbLogPath: { write() { /* Deliberately discard all driver log records. */ } },
      ...DECODE,
    });
    await client.connect();
    const collection = client.db(manifest.database).collection('companies');
    if (o.inspect) { await inspect(collection, o, manifest); return; }
    const baseline = await snapshot(collection);
    let plan, forwardHash;
    if (o.inverse) {
      const loaded = await loadRecord(o, 'forward');
      const journal = (await readPrivate(journalPath(o, 'forward'))).toString('utf8');
      need(journal === 'PREIMAGES_DURABLE\nADD_INTENT\nADD_POSTCHECKED\nREMOVE_INTENT\nCOMPLETE_POSTCHECKED\n',
        'HOLD_FORWARD_NOT_CONFIRMED');
      forwardHash = hash(loaded.bytes);
      plan = planInverse(baseline, manifest, o, loaded.record);
    } else plan = planForward(baseline, manifest, o);
    assertSnapshots(await snapshot(collection), baseline); // Detect visible drift even in advisory dry-run.
    if (!o.apply) { console.log('ADVISORY_DRY_RUN_READY_NOT_FENCED'); return; }
    const recordBytes = makeRecord(o, manifest, baseline, plan, forwardHash);
    await mutate(collection, o, fence, manifest, baseline, plan, recordBytes);
    await fence.assertHeld();
    // Keep quiescence if any earlier step is uncertain. Only release on completion.
    await fence.release();
    complete = true;
    await fs.rmdir(lock); await syncDirectory(o.stateDir);
    console.log('COMPLETE_POSTCHECKED');
  } finally {
    if (client) { try { await client.close(); } catch { /* No raw error output. */ } }
    // Failure deliberately leaves the per-lot lock and external fence in place.
    // Never retry a write, roll back automatically, or infer write failure from a timeout.
    if (o.apply && !complete && (lock || fence)) console.error('QUARANTINE_KEEP_ACQUIRED_FENCE_AND_ANY_LOCK');
  }
}
main().catch(error => {
  console.error(error instanceof Stop ? error.code : 'HOLD_OR_QUARANTINE_PRIVATE_REVIEW_REQUIRED');
  process.exitCode = 1; // Never print error.message, stack, database values, URI, routes or secrets.
});
