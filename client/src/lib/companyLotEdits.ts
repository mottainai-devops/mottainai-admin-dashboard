export interface ReadableCompanyLot {
  lotCode: string;
  lotName: string;
  hasPaytWebhook?: boolean;
  hasMonthlyWebhook?: boolean;
}

export interface EditableCompanyLot extends ReadableCompanyLot {
  paytWebhook: string;
  monthlyWebhook: string;
}

export function initializeCompanyLots(lots: ReadableCompanyLot[]): EditableCompanyLot[] {
  // Explicit allowlist: never copy destination fields from a query response.
  return lots.map(lot => ({
    lotCode: lot.lotCode,
    lotName: lot.lotName,
    paytWebhook: "",
    monthlyWebhook: "",
  }));
}

export function buildCompanyLotChanges(
  company: { editRevision: string; operationalLots: ReadableCompanyLot[] },
  edited: EditableCompanyLot[]
) {
  const before = new Map(company.operationalLots.map(lot => [lot.lotCode, lot]));
  const after = new Set(edited.map(lot => lot.lotCode));
  return {
    expectedRevision: company.editRevision,
    removeLotCodes: company.operationalLots.filter(lot => !after.has(lot.lotCode)).map(lot => lot.lotCode),
    upsertLots: edited.filter(lot => {
      const existing = before.get(lot.lotCode);
      return !existing || existing.lotName !== lot.lotName || lot.paytWebhook.trim() || lot.monthlyWebhook.trim();
    }).map(lot => ({
      lotCode: lot.lotCode,
      lotName: lot.lotName,
      ...(lot.paytWebhook.trim() ? { paytWebhook: lot.paytWebhook.trim() } : {}),
      ...(lot.monthlyWebhook.trim() ? { monthlyWebhook: lot.monthlyWebhook.trim() } : {}),
    })),
  };
}
