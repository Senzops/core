import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import dashboardSpec from '../openapi/dashboard.json';
import publicSpec from '../openapi/public.json';

// ============================================================================
// API docs: Swagger UI at /docs, with the public and the dashboard API in one list.
// The specs are open to everyone. The routes they describe ask for their own login.
// Everything is served from here, so it also works on closed networks.
// ============================================================================

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Senzor API</title>
  <link rel="stylesheet" href="/docs/swagger-ui.css">
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="/docs/swagger-ui-bundle.js"></script>
  <script src="/docs/swagger-ui-standalone-preset.js"></script>
  <script src="/docs/init.js"></script>
</body>
</html>
`;

// "Try it out" is limited to GET: ingest would write into real data.
const INIT = `SwaggerUIBundle({
  urls: [
    { name: 'Public API', url: '/docs/openapi.json' },
    { name: 'Dashboard API', url: '/docs/dashboard.json' },
  ],
  dom_id: '#swagger-ui',
  presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
  layout: 'StandaloneLayout', // Shows the list
  deepLinking: true,
  docExpansion: 'none',
  filter: true,
  supportedSubmitMethods: ['get'],
  validatorUrl: null,
});
`;

export const docsRouter = Router();

docsRouter.use(rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false }));

// Replaces the API's policy on these pages only. Unlike the default, it leaves out
// upgrade-insecure-requests, which breaks self-hosted installs without HTTPS.
docsRouter.use(helmet.contentSecurityPolicy({
  useDefaults: false,
  directives: {
    defaultSrc: ["'none'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'],
    connectSrc: ["'self'"],
    baseUri: ["'none'"],
    formAction: ["'none'"],
    frameAncestors: ["'none'"],
  },
}));

docsRouter.get('/', (_req, res) => { res.type('html').send(PAGE); });
docsRouter.get('/init.js', (_req, res) => { res.type('js').send(INIT); });
docsRouter.get('/openapi.json', (_req, res) => { res.set('Cache-Control', 'no-cache').json(publicSpec); });
docsRouter.get('/dashboard.json', (_req, res) => { res.set('Cache-Control', 'no-cache').json(dashboardSpec); });
for (const file of ['swagger-ui.css', 'swagger-ui-bundle.js', 'swagger-ui-standalone-preset.js']) {
  // Resolved by path: importing the package would load the whole UI into the server's memory
  const location = require.resolve(`swagger-ui-dist/${file}`);
  docsRouter.get(`/${file}`, (_req, res) => { res.sendFile(location, { maxAge: '1h' }); });
}
