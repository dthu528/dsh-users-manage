/**
 * Member-root redirect as a WebServer request middleware.
 *
 * The shipped Remote Connection plugin owns the exact `/` route in DSH 0.3,
 * so this plugin no longer registers a competing exact route. Member
 * hostnames still land on `/lan/`; owner hostnames continue to the native
 * root page unchanged.
 */
export function createAdministratorEntry(auth) {
  return async (req, res, next) => {
    try {
      auth.trust({ host: req.headers.host });
    } catch {
      return next();
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal');
    if (url.pathname !== '/' && url.pathname !== '/index.html') return next();
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store, private', allow: 'GET, HEAD' });
      res.end('GET or HEAD required');
      return;
    }
    res.writeHead(302, { location: '/lan/', 'cache-control': 'no-store, private', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
    res.end();
  };
}
