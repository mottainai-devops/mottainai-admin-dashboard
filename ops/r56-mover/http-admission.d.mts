import type { Request, RequestHandler } from 'express';
export interface AdmissionRuntime {
  gate: { admit(identity: {holder: string; kind: string}): Promise<unknown>; release(reservation: unknown): Promise<void> };
  establishedHolder(req: Request): Promise<string>;
}
export function createAdmissionMiddleware(runtime: AdmissionRuntime | undefined): RequestHandler;
