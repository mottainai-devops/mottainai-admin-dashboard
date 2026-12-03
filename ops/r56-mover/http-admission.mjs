// Importable by Admin/Platform before body parsers, uploads, routes, or cache-sensitive reads.
// Runtime binding is server-private, not req.body. Missing runtime is a terminal HOLD.
// Framework handlers MUST call complete() only after all awaited/detached work has settled.
// Socket finish/close never releases: they do not prove downstream completion.
export function createAdmissionMiddleware(runtime) {
  return async function t64Admission(req, res, next) {
    if (!runtime?.gate || !runtime?.establishedHolder) {
      res.statusCode = 503; res.end('T64_ADMISSION_HOLD'); return;
    }
    try {
      const holder = await runtime.establishedHolder(req);
      const reservation = await runtime.gate.admit({ holder, kind: 'http-ownership-consumer' });
      let complete = false;
      res.locals ??= {};
      res.locals.t64Admission = Object.freeze({
        reservationId: reservation.id,
        async complete() {
          if (complete) throw new Error('ADMISSION_ALREADY_COMPLETED');
          await runtime.gate.release(reservation); complete = true;
        }
      });
      // Intentionally do NOT listen for finish/close/error to release.
      next();
    } catch {
      res.statusCode = 503; res.end('T64_ADMISSION_HOLD');
    }
  };
}
