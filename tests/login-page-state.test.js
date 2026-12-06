const {
  MIN_FIELD_WIDTH,
  MIN_FIELD_HEIGHT,
  isUsableField,
  classifyLoginPage,
} = require('../src/services/loginPageState');

/**
 * The measurements below are real: taken from weblogin.grab.com on 2026-12-06.
 * The username step renders a 388x48 username input AND a 174x6 password input
 * — the second is a spacer. Sizing matters because treating that spacer as "the
 * password step" is what made the bot skip the username and fail to log in.
 */

function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message || 'values differ'}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  }
}

const USERNAME_STEP = { usernameRect: { width: 388, height: 48 }, passwordRect: { width: 174, height: 6 } };
const PASSWORD_STEP = { passwordRect: { width: 344, height: 24 } };

module.exports = {
  name: 'Login page classification',
  tests: [
    {
      name: 'thresholds are the measured minimums',
      fn: async () => {
        assertEqual(MIN_FIELD_WIDTH, 100);
        assertEqual(MIN_FIELD_HEIGHT, 24);
      },
    },
    {
      name: 'a full-size field is usable',
      fn: async () => {
        assert(isUsableField({ width: 388, height: 48 }));
        assert(isUsableField({ width: 344, height: 24 }), 'the real password field is exactly 24px tall');
      },
    },
    {
      name: 'the collapsed 174x6 password spacer is not usable',
      fn: async () => {
        assertEqual(isUsableField({ width: 174, height: 6 }), false);
        assertEqual(isUsableField({ width: 60, height: 48 }), false, 'narrow field');
      },
    },
    {
      name: 'missing or malformed rects are not usable',
      fn: async () => {
        assertEqual(isUsableField(null), false);
        assertEqual(isUsableField(undefined), false);
        assertEqual(isUsableField({ width: NaN, height: 48 }), false);
      },
    },
    {
      name: 'the username step is classified as username, not password',
      fn: async () => {
        assertEqual(classifyLoginPage(USERNAME_STEP), 'username');
      },
    },
    {
      name: 'the password challenge is classified as password',
      fn: async () => {
        assertEqual(classifyLoginPage(PASSWORD_STEP), 'password');
      },
    },
    {
      name: 'a live portal wins over anything else',
      fn: async () => {
        assertEqual(classifyLoginPage({ ...PASSWORD_STEP, onPortal: true }), 'portal');
      },
    },
    {
      name: 'the saved-account chooser is named before the fields',
      fn: async () => {
        assertEqual(classifyLoginPage({ savedAccounts: true }), 'saved-accounts');
        assertEqual(classifyLoginPage({ ...USERNAME_STEP, savedAccounts: true }), 'saved-accounts');
      },
    },
    {
      name: 'an empty page is unknown',
      fn: async () => {
        assertEqual(classifyLoginPage({}), 'unknown');
        assertEqual(classifyLoginPage(), 'unknown');
        assertEqual(classifyLoginPage({ passwordRect: { width: 174, height: 6 } }), 'unknown');
      },
    },
  ],
};
