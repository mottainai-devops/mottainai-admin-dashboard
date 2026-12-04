import { describe, expect, it, vi } from 'vitest';
import { resolveInvoicePayer } from './persistedInvoicePayer';

const userId = '000000000000000000000003';
function fixture() {
  return { userId, buildingId: 'SYNTHETIC-BUILDING', billingOwnerCompanyId: 'synthetic-owner' };
}
function payer() {
  return { _id: userId, buildingId: 'SYNTHETIC-BUILDING', fullName: 'Synthetic Payer', email: 'payer@example.invalid', phone: '0000000000' };
}
function database(contact: any) {
  const findOne = vi.fn(async () => contact);
  const collection = vi.fn(() => ({ findOne }));
  return { db: { collection }, collection, findOne };
}
describe('established invoice payer evidence', () => {
  it('native/Survey ledger userId resolves ONLY customerdatas with exact identity and building', async () => {
    const { db, collection, findOne } = database(payer());
    await expect(resolveInvoicePayer(db, fixture())).resolves.toEqual({ fullName: 'Synthetic Payer', email: 'payer@example.invalid', phone: '0000000000' });
    expect(collection).toHaveBeenCalledOnce(); expect(collection).toHaveBeenCalledWith('customerdatas');
    expect(String(findOne.mock.calls[0][0]._id)).toBe(userId);
    expect(findOne.mock.calls[0][0].buildingId).toBe('SYNTHETIC-BUILDING');
  });
  it.each([null, undefined, {}, { ...payer(), _id: '000000000000000000000004' },
    { ...payer(), buildingId: 'SYNTHETIC-OTHER-BUILDING' }, { ...payer(), fullName: '' },
    { ...payer(), email: '' }, { ...payer(), email: 'null@example.invalid' },
    { ...payer(), billingOwnerCompanyId: 'synthetic-foreign-owner' }])('missing/conflicting payer %j holds without searching another collection or creating Unknown', async contact => {
    const { db, collection } = database(contact);
    await expect(resolveInvoicePayer(db, fixture())).rejects.toThrow(/held/);
    expect(collection).toHaveBeenCalledOnce(); expect(collection).toHaveBeenCalledWith('customerdatas');
  });
  it.each([undefined, '', '000', 'synthetic-invalid-id'])('invalid ledger userId %s holds before lookup', async value => {
    const { db, collection } = database(payer());
    await expect(resolveInvoicePayer(db, { ...fixture(), userId: value })).rejects.toThrow(/held/);
    expect(collection).not.toHaveBeenCalled();
  });
  it('explicit matching captured contact owner is accepted; current contact company is never substituted as ledger owner', async () => {
    const { db } = database({ ...payer(), billingOwnerCompanyId: 'synthetic-owner', ownerCompanyId: 'synthetic-current-company' });
    await expect(resolveInvoicePayer(db, fixture())).resolves.toBeDefined();
    expect(fixture().billingOwnerCompanyId).toBe('synthetic-owner');
  });
});
