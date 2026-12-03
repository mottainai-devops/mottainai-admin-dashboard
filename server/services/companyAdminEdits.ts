import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { IOperationalLot } from "../models/Company";

export interface AdminLot {
  lotCode: string;
  lotName: string;
  paytWebhook?: string;
  monthlyWebhook?: string;
}

export interface AdminLotChanges {
  expectedRevision: string;
  removeLotCodes: string[];
  upsertLots: AdminLot[];
}

const conflict = () => new TRPCError({
  code: "CONFLICT",
  message: "Company changed while this form was open. Reopen it and review the current lots before saving.",
});

// This token contains no route destinations, PINs, provider or bank fields.
// The database separately compares the full fresh server-side lots at write time.
export function companyEditRevision(company: any): string {
  const source = typeof company.toObject === "function" ? company.toObject() : company;
  return createHash("sha256").update(JSON.stringify({
    id: String(source._id),
    updatedAt: source.updatedAt ?? null,
    active: source.active,
    companyType: source.companyType,
    parentCompanyId: source.parentCompanyId == null ? null : String(source.parentCompanyId),
    lots: (source.operationalLots || []).map((lot: AdminLot) => [lot.lotCode, lot.lotName]),
  })).digest("hex");
}

export function mergeOperationalLotsForAdminUpdate(requestedLots: AdminLot[], existingLots: AdminLot[]) {
  const existingByCode = new Map(existingLots.map(lot => [lot.lotCode, lot]));
  if (new Set(requestedLots.map(lot => lot.lotCode)).size !== requestedLots.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Duplicate operational lots are not allowed." });
  }
  return requestedLots.map(lot => {
    const existing = existingByCode.get(lot.lotCode);
    const paytWebhook = lot.paytWebhook?.trim() || existing?.paytWebhook;
    const monthlyWebhook = lot.monthlyWebhook?.trim() || existing?.monthlyWebhook;
    if (!paytWebhook || !paytWebhook.trim() || !monthlyWebhook || !monthlyWebhook.trim()) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Both routes are required for a lot without retained configuration." });
    }
    return { ...existing, lotCode: lot.lotCode, lotName: lot.lotName, paytWebhook, monthlyWebhook };
  });
}

export function applyAdminLotChanges(company: any, changes: AdminLotChanges) {
  if (changes.expectedRevision !== companyEditRevision(company)) throw conflict();
  const source = typeof company.toObject === "function" ? company.toObject() : company;
  const existing: IOperationalLot[] = source.operationalLots || [];
  const existingCodes = new Set(existing.map(lot => lot.lotCode));
  const removals = new Set(changes.removeLotCodes);
  const upserts = new Map(changes.upsertLots.map(lot => [lot.lotCode, lot]));
  if (removals.size !== changes.removeLotCodes.length || upserts.size !== changes.upsertLots.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Duplicate lot edits are not allowed." });
  }
  for (const code of [...removals, ...upserts.keys()]) {
    // Ownership additions must use the separate guarded transfer path, not this
    // single-company form. Never inherit another company's redacted routes.
    if (!existingCodes.has(code)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Adding or transferring lots requires the guarded lot-management path." });
    }
    if (removals.has(code) && upserts.has(code)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "A lot cannot be removed and edited together." });
    }
  }
  return existing.filter(lot => !removals.has(lot.lotCode)).map(lot => {
    const requested = upserts.get(lot.lotCode);
    return requested ? mergeOperationalLotsForAdminUpdate([requested], [lot])[0] : lot;
  });
}

export { conflict as companyEditConflict };
