import { verify } from 'node:crypto';
import { BSON } from 'mongodb';
import { need } from './admission.mjs';
// No signing or key generation API. Public keys are pinned by trusted private runtime, not body input.
export const proofBytes = body => Buffer.from(BSON.EJSON.stringify(body, { relaxed: false }));
export function createTrustedProofVerifier(pinnedKeys) {
  return async function verifyTrusted({ proof, requestHash, binding, purpose = 'execute' }) {
    need(proof?.schema === 't64-operator-proof-v1' && Array.isArray(proof.approvals), 'PROOF_ENVELOPE_REQUIRED');
    const roles = ['owner', 'routing', 'scope'];
    const keys = roles.map(role => pinnedKeys?.[role]);
    need(keys.every(key => key?.keyId && key?.publicKey) && new Set(keys.map(key => String(key.publicKey))).size === roles.length,
      'INDEPENDENT_PINNED_TRUST_REQUIRED');
    need(proof.approvals.length === roles.length, 'EXACT_APPROVAL_ROLES_REQUIRED');
    let claims;
    for (const role of roles) {
      const matches = proof.approvals.filter(approval => approval.role === role);
      need(matches.length === 1, 'APPROVAL_ROLE_REQUIRED');
      const approval = matches[0]; const { signature, ...body } = approval;
      const pin = pinnedKeys[role];
      need(body.keyId === pin.keyId && body.purpose === purpose && body.requestHash === requestHash
        && body.epoch === binding.epoch && body.maintenanceId === binding.maintenanceId,
      'APPROVAL_BINDING');
      need(Number.isSafeInteger(body.issuedAt) && Number.isSafeInteger(body.expiresAt)
        && body.issuedAt <= Date.now() && body.expiresAt > Date.now()
        && body.expiresAt - body.issuedAt <= 900000, 'APPROVAL_EXPIRED');
      need(typeof signature === 'string' && verify(null, proofBytes(body), pin.publicKey, Buffer.from(signature, 'base64')),
        'APPROVAL_SIGNATURE');
      need(body.claims?.requestHash === requestHash && body.claims?.epoch === binding.epoch
        && body.claims?.maintenanceId === binding.maintenanceId && body.claims?.expiresAt <= body.expiresAt,
        'CLAIMS_BINDING');
      const encoded = BSON.EJSON.stringify(body.claims, { relaxed: false });
      if (claims) need(encoded === claims.encoded, 'APPROVAL_CLAIMS_DISAGREE');
      else claims = { encoded, value: body.claims };
    }
    return claims.value;
  };
}
