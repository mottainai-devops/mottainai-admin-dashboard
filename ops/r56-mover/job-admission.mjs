import { withAdmission } from './admission.mjs';
// Registration is not execution. Missing trusted runtime holds callbacks without side effects.
export function registerAdmittedCron(cron, expression, runtime, work) {
  return cron.schedule(expression, async () => {
    if (!runtime?.gate || typeof runtime.holder !== 'string') return { status: 'T64_BACKGROUND_HOLD' };
    return withAdmission(runtime.gate, { holder: runtime.holder, kind: 'background-job' }, work);
  });
}
