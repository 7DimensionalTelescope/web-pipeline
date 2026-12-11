// `npm start` only (never bundled): send /pipeline/api to the local dev backend (backend/devserver.py).
const { createProxyMiddleware } = require('http-proxy-middleware');

module.exports = function (app) {
  app.use(
    createProxyMiddleware('/pipeline/api', {
      target: process.env.DEV_API_TARGET || 'http://127.0.0.1:5001',
      pathRewrite: { '^/pipeline/api': '/api' },
    })
  );
};
