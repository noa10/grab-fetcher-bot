// Which login screen is Grab showing?
//
// weblogin.grab.com is an SPA that keeps several tabs' worth of markup in the
// DOM at once. Measured on 2026-12-06, the username step renders BOTH
// `input[placeholder="Enter your username"]` (388x48) and a collapsed
// `input[name="password"]` (174x6) — the latter is a layout spacer, not a field
// anyone can type into. Treating "an input exists" as "the step is showing" made
// the bot skip the username, submit a bare password and bounce back to the login
// page, which surfaced as the misleading "Login failed - still on login page
// (check credentials)".
//
// So visibility is judged by size, and the username step is recognised before
// the password step. Thresholds come from those measurements: the real password
// challenge input is 344x24, the spacer is 6px tall.

const MIN_FIELD_WIDTH = 100;
const MIN_FIELD_HEIGHT = 24;

/** A field the user could actually type into, not a collapsed spacer. */
function isUsableField(rect) {
  if (!rect) return false;
  const { width, height } = rect;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
  return width >= MIN_FIELD_WIDTH && height >= MIN_FIELD_HEIGHT;
}

/**
 * Classify the page.
 *
 * @param {object} state
 * @param {boolean} state.onPortal      already on merchant.grab.com
 * @param {boolean} state.savedAccounts the "ready to jump back in" chooser
 * @param {{width:number,height:number}|null} state.usernameRect
 * @param {{width:number,height:number}|null} state.passwordRect
 * @returns {'portal'|'saved-accounts'|'username'|'password'|'unknown'}
 */
function classifyLoginPage(state = {}) {
  const { onPortal, savedAccounts, usernameRect, passwordRect } = state;
  if (onPortal) return 'portal';
  // The chooser has no fields at all, so it has to be named before them.
  if (savedAccounts) return 'saved-accounts';
  // Username first: on that step a password input exists but is a spacer.
  if (isUsableField(usernameRect)) return 'username';
  if (isUsableField(passwordRect)) return 'password';
  return 'unknown';
}

module.exports = {
  MIN_FIELD_WIDTH,
  MIN_FIELD_HEIGHT,
  isUsableField,
  classifyLoginPage,
};
