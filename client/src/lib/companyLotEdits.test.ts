import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { buildCompanyLotChanges, initializeCompanyLots } from "./companyLotEdits";

vi.stubGlobal("React", React);
vi.mock("@/lib/trpc", () => ({ trpc: { lots: { list: { useQuery: vi.fn(() => ({ data: { lots: [] }, isLoading: false })) } } } }));
import { LotSelector } from "@/components/LotSelector";

const existing = { lotCode: "SYN-001", lotName: "Synthetic lot", hasPaytWebhook: true, hasMonthlyWebhook: true };
const blank = { lotCode: existing.lotCode, lotName: existing.lotName, paytWebhook: "", monthlyWebhook: "" };
const company = { editRevision: "a".repeat(64), operationalLots: [existing] };
const htmlFor = (props: Partial<React.ComponentProps<typeof LotSelector>> = {}) => renderToStaticMarkup(
  React.createElement("form", null, React.createElement(LotSelector, { selectedLots: [blank], onLotsChange: () => {}, ...props }))
);
const routeInputs = (html: string) => (html.match(/<input\b[^>]*>/g) || []).filter(tag => /id="(?:payt|monthly)Webhook_/.test(tag));
const required = (tag: string) => /\brequired(?:=|\s|>)/.test(tag);
const empty = (tag: string) => /\bvalue=""/.test(tag);

// Validate actual serialized HTML's standard valueMissing constraints rather
// than bypassing the form with a direct handler call. No browser or network.
describe("native form constraints for redacted company lots", () => {
  it("renders optional blank route controls only when the same existing lot has retained routes", () => {
    const inputs = routeInputs(htmlFor({ existingLots: [existing], allowAdd: false }));
    expect(inputs).toHaveLength(2);
    expect(inputs.every(tag => empty(tag) && !required(tag))).toBe(true);
  });

  it("renders both new-lot blanks required, so ordinary HTML blocks Save", () => {
    const inputs = routeInputs(htmlFor());
    expect(inputs).toHaveLength(2);
    expect(inputs.every(tag => empty(tag) && required(tag))).toBe(true);
  });

  it("does not let redaction flags on a different lot make a genuine new lot optional", () => {
    const inputs = routeInputs(htmlFor({ existingLots: [{ ...existing, lotCode: "OTHER-001" }] }));
    expect(inputs.every(required)).toBe(true);
  });

  it("requires a missing existing route while allowing omission of the other retained route", () => {
    const inputs = routeInputs(htmlFor({ existingLots: [{ ...existing, hasMonthlyWebhook: false }] }));
    expect(inputs.map(required)).toEqual([false, true]);
  });

  it("renders supplied genuine new route values valid against required constraints", () => {
    const inputs = routeInputs(htmlFor({ selectedLots: [{ ...blank, paytWebhook: "synthetic-new-payt", monthlyWebhook: "synthetic-new-monthly" }] }));
    expect(inputs.every(tag => required(tag) && !empty(tag))).toBe(true);
  });

  it("renders no phantom required route inputs after removing the final lot", () => {
    const html = htmlFor({ selectedLots: [], existingLots: [existing], allowAdd: false });
    expect(routeInputs(html)).toEqual([]);
    expect(html).toContain("Removing the final lot is allowed");
    expect(html).not.toContain("Search &amp; Add Operational Lots");
  });

  it("never puts route destinations or provider data into placeholders, values, or markup", () => {
    const html = htmlFor({ existingLots: [{ ...existing, paytWebhook: "synthetic-secret-payt", monthlyWebhook: "synthetic-secret-monthly" } as any], allowAdd: false });
    expect(html).not.toContain("synthetic-secret");
    expect(html).toContain("retain configured route");
  });
});

describe("minimal company edit delta", () => {
  it("initializes by explicit allowlist with empty values, never query route values", () => {
    expect(initializeCompanyLots([{ ...existing, paytWebhook: "synthetic-secret" } as any])).toEqual([blank]);
  });

  it("sends no full array, unchanged lot copies, or blank route fields for an ordinary edit", () => {
    expect(buildCompanyLotChanges(company, [blank])).toEqual({ expectedRevision: company.editRevision, removeLotCodes: [], upsertLots: [] });
  });

  it("sends only an intentional removal for zero lots", () => {
    expect(buildCompanyLotChanges(company, [])).toEqual({ expectedRevision: company.editRevision, removeLotCodes: [existing.lotCode], upsertLots: [] });
  });

  it("includes only deliberate trimmed route replacements and keeps unrelated lots out", () => {
    const two = { ...company, operationalLots: [existing, { ...existing, lotCode: "SYN-002" }] };
    const delta = buildCompanyLotChanges(two, [{ ...blank, paytWebhook: "  synthetic-replacement  " }, { ...blank, lotCode: "SYN-002" }]);
    expect(delta.upsertLots).toEqual([{ lotCode: blank.lotCode, lotName: blank.lotName, paytWebhook: "synthetic-replacement" }]);
    expect(delta.removeLotCodes).toEqual([]);
  });

  it("wires the normal editor to deltas, a six-character optional PIN and zero-lot support", () => {
    const source = fs.readFileSync(new URL("../pages/Companies.tsx", import.meta.url), "utf8");
    const update = source.split("const handleUpdate")[1].split("const handleDelete")[0];
    expect(update).toContain("lotChanges: buildCompanyLotChanges(selectedCompany, editLots)");
    expect(update).not.toContain("operationalLots:");
    expect(update).not.toContain("editLots.length === 0");
    expect(source).toMatch(/id="edit-pin"[^>]*minLength=\{4\} maxLength=\{6\}/);
    expect(source).toContain("existingLots={selectedCompany.operationalLots} allowAdd={false}");
  });
});
