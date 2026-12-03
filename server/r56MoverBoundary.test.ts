import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createAdmissionMiddleware } from '../ops/r56-mover/http-admission.mjs';

describe('R56 candidate maintenance boundary (not all-writer certification)', () => {
  it('holds actual request path with no trusted runtime and ignores a claimed body fence', async () => {
    let called = false;
    const response: any = { statusCode: 200, end(value: string) { this.body = value; } };
    await createAdmissionMiddleware(undefined)({ body: { fenced: true } } as any, response, () => { called = true; });
    expect(called).toBe(false); expect(response.statusCode).toBe(503); expect(response.body).toBe('T64_ADMISSION_HOLD');
  });
  for (const file of ['server/_core/index.ts', 'server/_core/index.prod.ts']) {
    it(`${file} mounts terminal hold before HTTP parsers/routes`, () => {
      const source = readFileSync(file, 'utf8');
      expect(source.indexOf('app.use(createAdmissionMiddleware(undefined))')).toBeGreaterThan(0);
      expect(source.indexOf('app.use(createAdmissionMiddleware(undefined))')).toBeLessThan(source.indexOf('app.use(express.json'));
    });
  }
  it('production service defaults to blocked and gate contains no TTL auto-open', () => {
    expect(readFileSync('ops/r56-mover/service.mjs','utf8')).toContain('PRODUCTION_BLOCKED_ALL_WRITERS_AND_DIRECT_DB_ISOLATION_UNPROVEN');
    const source = readFileSync('ops/r56-mover/admission.mjs','utf8');
    expect(source).not.toContain('expireAfterSeconds'); expect(source).not.toContain('setTimeout(');
  });
});
