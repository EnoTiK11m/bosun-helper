'use strict';
const path = require('node:path');
const { withBrowserSession } = require('./browser/harness/chromium');
const run = require('./browser/synthetic-mv3');
withBrowserSession(({ browserVersion }) => run({ browserVersion, root: path.resolve(__dirname, '..') }),
  { browserArgs: ['--enable-unsafe-extension-debugging', '--disable-background-networking'] })
  .catch(error => { console.error('Synthetic MV3 test failed: ' + error.message); process.exitCode = 1; });
