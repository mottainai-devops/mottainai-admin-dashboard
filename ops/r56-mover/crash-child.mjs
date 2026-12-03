// Test helper only: no CLI or environment production URI accepted.
import { MongoClient } from 'mongodb';
import { MongoAdmissionGate } from './admission.mjs';
import { MongoMoveStore, hash } from './mongo-store.mjs';
import { FencedMoveService } from './service.mjs';
const [databaseName, encoded] = process.argv.slice(2);
if (!/^r56_mover_test_[a-f0-9]+$/.test(databaseName ?? '')) throw new Error('DISPOSABLE_DB_ONLY');
const { request, binding, claims } = JSON.parse(Buffer.from(encoded, 'base64').toString());
const client = new MongoClient('mongodb://127.0.0.1:27956/?directConnection=true&retryWrites=false');
await client.connect();
const db = client.db(databaseName); const gate = new MongoAdmissionGate(db);
const store = new MongoMoveStore(db, gate, async point => {
  if (point === 'leg-0:after') { process.send?.({ checkpoint: point }); await new Promise(() => {}); }
});
const service = new FencedMoveService(store, {
  boundary: { async verify() { if (!databaseName.startsWith('r56_mover_test_')) throw new Error('LOCAL_ONLY'); } },
  verifyTrusted: async ({ requestHash }) => { if (requestHash !== hash(request)) throw new Error('BINDING'); return claims; }
});
await service.execute(request, { binding, proof: null });
await client.close();
