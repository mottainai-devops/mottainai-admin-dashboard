import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getCompanyById: vi.fn(),
  updateCompanyForAdminEdit: vi.fn(),
  updateCompany: vi.fn(),
  createCompany: vi.fn(),
}));
vi.mock("./db", () => dbMocks);
vi.mock("./mongodb", () => ({
  connectToMongoDB: vi.fn(() => { throw new Error("Offline test must not connect"); }),
}));
import { appRouter, serializeCompanyForAdminRead } from "./routers";
import { applyAdminLotChanges, companyEditRevision, mergeOperationalLotsForAdminUpdate } from "./services/companyAdminEdits";

const lot = (code = "SYN-001") => ({
  lotCode: code, lotName: "Synthetic lot", paytWebhook: "synthetic-payt-route", monthlyWebhook: "synthetic-monthly-route",
});
const makeCompany = () => ({
  _id: "synthetic-company", companyId: "SYNTHETIC", companyName: "Synthetic Company",
  updatedAt: new Date("2026-01-01T00:00:00Z"), active: true, companyType: "independent",
  operationalLots: [lot(), lot("SYN-002")],
});
const caller = (user: unknown = { _id: "synthetic-admin", role: "admin" }) => appRouter.createCaller({
  user, req: { headers: {} }, res: {}, adminToken: null,
} as any).companies;
const changes = (company: any, override: any = {}) => ({
  expectedRevision: companyEditRevision(company), removeLotCodes: [], upsertLots: [], ...override,
});

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getCompanyById.mockResolvedValue(makeCompany());
  dbMocks.updateCompany.mockResolvedValue(makeCompany());
  dbMocks.updateCompanyForAdminEdit.mockImplementation(async (_id, data, company, lots) => ({ ...company, ...data, operationalLots: lots }));
});

describe("guarded normal admin company edits", () => {
  it.each([undefined, "", "   "])("retains omitted/redacted routes (%s) only from the same stored lot", value => {
    expect(mergeOperationalLotsForAdminUpdate([{ lotCode: "SYN-001", lotName: "Rename", paytWebhook: value, monthlyWebhook: value }], [lot()])[0])
      .toMatchObject({ ...lot(), lotName: "Rename" });
  });

  it("supports deliberate route replacements without clearing the other route or unknown lot metadata", () => {
    const company = makeCompany();
    Object.assign(company.operationalLots[0], { historicalMarker: "keep" });
    const result = applyAdminLotChanges(company, changes(company, { upsertLots: [{ lotCode: "SYN-001", lotName: "Rename", paytWebhook: "new-synthetic-route" }] }));
    expect(result[0]).toMatchObject({ paytWebhook: "new-synthetic-route", monthlyWebhook: lot().monthlyWebhook, historicalMarker: "keep" });
    expect(result[1]).toBe(company.operationalLots[1]);
  });

  it("allows an ordinary name edit with no route values, returns redacted output and never uses the unguarded writer", async () => {
    const company = makeCompany();
    const result = await caller().update({ id: company._id, companyName: "Renamed synthetic company", lotChanges: changes(company) });
    expect(result).toMatchObject({ companyName: "Renamed synthetic company", operationalLots: [{ lotCode: "SYN-001", hasPaytWebhook: true }, { lotCode: "SYN-002" }] });
    expect(JSON.stringify(result)).not.toContain("synthetic-payt-route");
    expect(JSON.stringify(result)).not.toContain("synthetic-monthly-route");
    expect(dbMocks.updateCompany).not.toHaveBeenCalled();
    expect(dbMocks.updateCompanyForAdminEdit.mock.calls[0][3]).toEqual(company.operationalLots);
  });

  it("permits final-lot removal and an already empty company edit without special bypass", async () => {
    const company = { ...makeCompany(), operationalLots: [lot()] };
    dbMocks.getCompanyById.mockResolvedValue(company);
    const result = await caller().update({ id: company._id, lotChanges: changes(company, { removeLotCodes: ["SYN-001"] }) });
    expect(result?.operationalLots).toEqual([]);
    const empty = { ...company, operationalLots: [] };
    dbMocks.getCompanyById.mockResolvedValue(empty);
    expect((await caller().update({ id: empty._id, lotChanges: changes(empty) }))?.operationalLots).toEqual([]);
  });

  it.each(["removed", "added", "renamed", "timestamp", "scope"])("refuses a stale form after %s state changed without writing", async kind => {
    const original = makeCompany();
    const fresh = makeCompany();
    if (kind === "removed") fresh.operationalLots.shift();
    if (kind === "added") fresh.operationalLots.push(lot("SYN-003"));
    if (kind === "renamed") fresh.operationalLots[0].lotName = "Other edit";
    if (kind === "timestamp") fresh.updatedAt = new Date("2026-01-02T00:00:00Z");
    if (kind === "scope") fresh.companyType = "franchisee";
    dbMocks.getCompanyById.mockResolvedValue(fresh);
    await expect(caller().update({ id: original._id, lotChanges: changes(original, { removeLotCodes: ["SYN-001"] }) })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(dbMocks.updateCompanyForAdminEdit).not.toHaveBeenCalled();
    expect(dbMocks.updateCompany).not.toHaveBeenCalled();
  });

  it("reports an atomic compare failure if a transfer or routing writer wins between read and write", async () => {
    const company = makeCompany();
    dbMocks.updateCompanyForAdminEdit.mockResolvedValue(null);
    await expect(caller().update({ id: company._id, lotChanges: changes(company) })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(dbMocks.updateCompany).not.toHaveBeenCalled();
  });

  it.each([{}, { paytWebhook: "", monthlyWebhook: "" }, { paytWebhook: "synthetic-foreign-route", monthlyWebhook: "synthetic-foreign-route" }])("rejects cross-company or unknown-lot additions even with supplied routes", async routes => {
    const company = makeCompany();
    await expect(caller().update({ id: company._id, lotChanges: changes(company, { upsertLots: [{ lotCode: "OTHER-001", lotName: "Foreign", ...routes }] }) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(dbMocks.updateCompanyForAdminEdit).not.toHaveBeenCalled();
  });

  it("fails closed on legacy bulk arrays including zero and mixed old/new contracts", async () => {
    const company = makeCompany();
    for (const operationalLots of [[], [lot()]]) {
      await expect(caller().update({ id: company._id, operationalLots })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await expect(caller().update({ id: company._id, operationalLots: [], lotChanges: changes(company) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(dbMocks.updateCompanyForAdminEdit).not.toHaveBeenCalled();
    expect(dbMocks.updateCompany).not.toHaveBeenCalled();
  });

  it("rejects duplicate, conflicting and unknown removals", () => {
    const company = makeCompany();
    for (const override of [
      { removeLotCodes: ["SYN-001", "SYN-001"] },
      { removeLotCodes: ["OTHER-001"] },
      { upsertLots: [lot(), lot()] },
      { removeLotCodes: ["SYN-001"], upsertLots: [lot()] },
    ]) expect(() => applyAdminLotChanges(company, changes(company, override))).toThrow();
  });

  it("requires both routes on genuine new lots and cannot manufacture blank stored destinations", async () => {
    for (const missing of [undefined, "", "   "]) {
      expect(() => mergeOperationalLotsForAdminUpdate([{ lotCode: "NEW-001", lotName: "New", paytWebhook: missing, monthlyWebhook: missing }], [])).toThrow();
      await expect(caller().create({ companyId: "SYNTHETIC", companyName: "Synthetic", pin: "1234", operationalLots: [{ ...lot(), paytWebhook: missing as any }] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(dbMocks.createCompany).not.toHaveBeenCalled();
  });

  it("allows real configured new routes in the merge helper and create validation", async () => {
    expect(mergeOperationalLotsForAdminUpdate([lot()], [])).toEqual([lot()]);
    dbMocks.createCompany.mockResolvedValue(makeCompany());
    const created = await caller().create({ companyId: "SYNTHETIC", companyName: "Synthetic", pin: "1234", operationalLots: [lot()] });
    expect(created?._id).toBe("synthetic-company");
    expect(JSON.stringify(created)).not.toMatch(/synthetic-(payt|monthly)-route/);
    expect(created?.operationalLots[0]).not.toHaveProperty("paytWebhook");
    expect(dbMocks.createCompany).toHaveBeenCalledOnce();
  });

  it("does not derive the revision from route values or other secret fields", () => {
    const company = makeCompany();
    const redacted = serializeCompanyForAdminRead({ ...company, pin: "synthetic-pin", accountNumber: "synthetic-bank-data" });
    const changedSecrets = { ...company, operationalLots: company.operationalLots.map(l => ({ ...l, paytWebhook: "other-synthetic-route" })) };
    expect(redacted?.editRevision).toBe(companyEditRevision(changedSecrets));
    expect(JSON.stringify(redacted)).not.toMatch(/synthetic-(pin|bank-data|payt-route|monthly-route)/);
  });

  it("preserves partial non-lot updates for the existing company-type create follow-up", async () => {
    await caller().update({ id: "synthetic-company", companyType: "independent", parentCompanyId: null });
    expect(dbMocks.updateCompany).toHaveBeenCalledWith("synthetic-company", { companyType: "independent", parentCompanyId: null });
    expect(dbMocks.updateCompanyForAdminEdit).not.toHaveBeenCalled();
  });

  it.each([null, { _id: "synthetic-user", role: "user" }])("does not change authentication or admin-only edit authorization", async user => {
    const company = makeCompany();
    await expect(caller(user).update({ id: company._id, lotChanges: changes(company) })).rejects.toMatchObject({ code: user ? "FORBIDDEN" : "UNAUTHORIZED" });
    expect(dbMocks.getCompanyById).not.toHaveBeenCalled();
    expect(dbMocks.updateCompanyForAdminEdit).not.toHaveBeenCalled();
  });
});
