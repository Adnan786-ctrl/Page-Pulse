'use strict';

const config = require('./config');
const logger = require('./logger');
const { createApp } = require('./app');

const app = createApp();

const server = app.listen(config.port, () => {
  logger.info({ port: config.port }, 'page-pulse listening');
});

function shutdown(signal) {
  logger.info({ signal }, 'shutting down');
  server.close(() => process.exit(0));
  // Force-exit if connections don't drain in time.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = server;
