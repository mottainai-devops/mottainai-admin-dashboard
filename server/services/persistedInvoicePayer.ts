import { ObjectId } from 'mongodb';

/** Ledger userId references customerdatas, not the Admin customers collection.
 * Company authority is the immutable ledger billingOwnerCompanyId, never a current
 * contact assignment. Contact lookup cannot replace or repair that authority.
 */
export async function resolveInvoicePayer(db: any, record: any) {
  const userId = String(record.userId || '');
  if (!ObjectId.isValid(userId) || typeof record.buildingId !== 'string' || !record.buildingId.trim()) {
    throw new Error('Invoice held: established ledger payer is missing');
  }
  const contact = await db.collection('customerdatas').findOne({
    _id: new ObjectId(userId), buildingId: record.buildingId,
  }, { projection: { _id: 1, buildingId: 1, fullName: 1, email: 1, phone: 1, billingOwnerCompanyId: 1 } });
  if (!contact || String(contact._id) !== userId || contact.buildingId !== record.buildingId ||
      (contact.billingOwnerCompanyId != null && contact.billingOwnerCompanyId !== record.billingOwnerCompanyId) ||
      typeof contact.fullName !== 'string' || !contact.fullName.trim() ||
      typeof contact.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email.trim()) ||
      contact.email.toLowerCase().includes('null')) {
    throw new Error('Invoice held: established ledger payer is missing or conflicting');
  }
  return { fullName: contact.fullName.trim(), email: contact.email.trim().toLowerCase(),
    phone: typeof contact.phone === 'string' ? contact.phone : undefined };
}
