import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ connect: vi.fn().mockResolvedValue(undefined), update: vi.fn() }));
vi.mock("./mongodb", () => ({ connectToMongoDB: mocks.connect }));
vi.mock("./models/Company", () => ({ Company: { findOneAndUpdate: mocks.update } }));
import { updateCompanyForAdminEdit } from "./db";

const raw = {
  _id: "synthetic-company", updatedAt: new Date("2026-01-01T00:00:00Z"),
  operationalLots: [{ lotCode: "SYN-001", lotName: "Synthetic", paytWebhook: "synthetic-payt", monthlyWebhook: "synthetic-monthly" }],
};
beforeEach(() => vi.clearAllMocks());

describe("edit-only database compare and set", () => {
  it("compares fresh protected routes and timestamp atomically, and deliberately saves final zero lots", async () => {
    const result = { ...raw, operationalLots: [] };
    mocks.update.mockResolvedValue(result);
    await expect(updateCompanyForAdminEdit(raw._id, { companyName: "Edited" }, { toObject: () => raw } as any, [])).resolves.toEqual(result);
    expect(mocks.connect).toHaveBeenCalledOnce();
    const [predicate, update, options] = mocks.update.mock.calls[0];
    expect(predicate._id).toBe(raw._id);
    expect(predicate.$expr.$and).toContainEqual({ $eq: [{ $ifNull: ["$updatedAt", null] }, { $literal: raw.updatedAt }] });
    expect(predicate.$expr.$and).toContainEqual({ $eq: [{ $ifNull: ["$operationalLots", []] }, { $literal: raw.operationalLots }] });
    expect(update.$set).toMatchObject({ companyName: "Edited", operationalLots: [] });
    expect(update.$set.updatedAt).toBeInstanceOf(Date);
    expect(options).toEqual({ new: true });
    expect(update).not.toHaveProperty("$unset");
  });

  it("returns no match without a fallback/retry if another writer changed protected state", async () => {
    mocks.update.mockResolvedValue(null);
    await expect(updateCompanyForAdminEdit(raw._id, {}, { toObject: () => raw } as any, [])).resolves.toBeNull();
    expect(mocks.update).toHaveBeenCalledOnce();
  });

  it("handles legacy absent timestamps explicitly instead of an unguarded match", async () => {
    await updateCompanyForAdminEdit(raw._id, {}, { toObject: () => ({ ...raw, updatedAt: undefined }) } as any, []);
    expect(mocks.update.mock.calls[0][0].$expr.$and).toContainEqual({ $eq: [{ $ifNull: ["$updatedAt", null] }, { $literal: null }] });
  });
});
