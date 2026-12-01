// test/support/env.js — loads the server's .env for the tests, if there is
// one, without overriding anything already set. Nothing is printed.

const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', '..', '.env');
if (typeof process.loadEnvFile === 'function' && fs.existsSync(file)) {
  try {
    process.loadEnvFile(file);
  } catch (_) {
    // An unreadable .env only means the tests that need its keys are skipped.
  }
}

module.exports = {
  hasModelKey: !!process.env.OPENAI_API_KEY,
  hasFirebase: !!(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT_PATH)
};
