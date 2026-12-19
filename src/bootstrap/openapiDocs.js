'use strict';

const express = require('express');
const { readEnv } = require('../config/env');
const { spec, publicSpec, swaggerUiMiddleware, swaggerUiSetup,
  swaggerUiPublicSetup, swaggerUiPublicMiddleware } = require('../config/openapi');
const { createSwaggerCspMiddleware } = require('../middleware/csp');

function mountOpenApiDocs(app, requireApiKey, source = process.env) {
  const isProduction = source.NODE_ENV === 'production';
  // Keep explicitly configured legacy production deployments compatible.
  const mode = isProduction && !source.API_DOCS_MODE && source.API_DOCS_PUBLIC
    ? (readEnv('API_DOCS_PUBLIC', source) ? 'authenticated' : 'disabled')
    : readEnv('API_DOCS_MODE', source);
  if (mode !== 'public' && mode !== 'authenticated') return;
  const authenticated = mode === 'authenticated';
  const docsAuth = authenticated ? [requireApiKey] : [];
  const serveSpec = (req, res) => {
    if (authenticated) res.set('Cache-Control', 'private, no-store');
    return res.json(authenticated ? spec : publicSpec);
  };
  const ui = authenticated ? swaggerUiSetup : swaggerUiPublicSetup;
  const swaggerCsp = createSwaggerCspMiddleware();
  const uiFiles = authenticated ? swaggerUiMiddleware : swaggerUiPublicMiddleware;
  const protectUi = (req, res, next) => {
    if (authenticated) res.set('Cache-Control', 'private, no-store');
    return swaggerCsp(req, res, next);
  };
  app.use('/api/docs', ...docsAuth, protectUi, uiFiles, ui);
  app.get('/api/openapi.json', ...docsAuth, serveSpec);
  if (!isProduction) {
    const docsAlias = express.Router();
    docsAlias.use((req, res, next) => {
      if (req.path === '/' || /^\/(?:swagger-ui[^/]*|favicon-[^/]*)$/.test(req.path)) return next();
      return next('router');
    }, ...docsAuth, protectUi, uiFiles, ui);
    app.use('/docs', docsAlias);
    app.get('/openapi.json', ...docsAuth, serveSpec);
  }
}

module.exports = { mountOpenApiDocs };
