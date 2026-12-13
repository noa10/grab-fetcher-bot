const puppeteer = require('puppeteer');
const fs = require('fs-extra');
const path = require('path');
const logger = require('../utils/logger');
const {
  sleep,
  randomDelay,
  getRandomUserAgent,
  retryWithBackoff
} = require('../utils/helpers');
const { classifyLoginPage, isUsableField } = require('./loginPageState');

// A persistent Chromium profile is what makes the portal session survive between
// runs. Without it every poll is a brand-new browser: Grab sees a new device and
// emails a "New Device Login" alert each time (measured: 109 in one day at a
// 5-minute poll). The profile also stores the device identity cookie, so the
// alerts stop even when the session itself has expired.
const PROFILE_DIR = process.env.BROWSER_PROFILE_DIR ||
  path.join(process.cwd(), '.browser-profile');
const COOKIE_FILE = path.join(PROFILE_DIR, 'session-cookies.json');

/**
 * Keep one user agent for the life of the profile.
 *
 * A rotating UA is worse than useless here: it changes the browser fingerprint on
 * every run, which invalidates the device identity Grab stored in the profile and
 * re-triggers the device-login alert even with valid cookies.
 */
function stableUserAgent() {
  const uaFile = path.join(PROFILE_DIR, 'user-agent.txt');
  try {
    const saved = fs.readFileSync(uaFile, 'utf8').trim();
    if (saved) return saved;
  } catch (e) {
    // First run, or the profile was cleared.
  }
  const ua = getRandomUserAgent();
  try {
    fs.ensureDirSync(PROFILE_DIR);
    fs.writeFileSync(uaFile, ua);
  } catch (e) {
    logger.puppeteer(`Could not persist user agent: ${e.message}`);
  }
  return ua;
}

class GrabBot {
  constructor() {
    this.browser = null;
    this.page = null;
    this.isLoggedIn = false;
    this.lastActivity = null;
    this.sessionTimeout = 30 * 60 * 1000;
  }

  async initBrowser() {
    try {
      logger.puppeteer('Initializing browser...');

      const browserOptions = {
        headless: process.env.HEADLESS_MODE === 'true',
        userDataDir: PROFILE_DIR,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-accelerated-2d-canvas',
          '--no-first-run',
          '--no-zygote',
          '--disable-gpu',
          '--disable-features=VizDisplayCompositor',
          '--disable-background-timer-throttling',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding'
        ],
        defaultViewport: { width: 1366, height: 768 },
        // Puppeteer's default CDP timeout is 180s. On this box a cold Chromium
        // start under memory pressure has taken longer than that, which surfaced
        // as "Page.addScriptToEvaluateOnNewDocument timed out" and failed the
        // whole run before any page existed. Give startup room to finish.
        protocolTimeout: 300000
      };

      // Allow manual override for self-hosted environments
      if (process.env.PUPPETEER_EXECUTABLE_PATH) {
        browserOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
      } else if (process.env.NODE_ENV === 'production') {
        const chromium = require('@sparticuz/chromium');
        browserOptions.executablePath = await chromium.executablePath();
        browserOptions.args = [...browserOptions.args, ...chromium.args];
      }

      this.browser = await puppeteer.launch(browserOptions);
      this.page = await this.browser.newPage();

      if (process.env.USER_AGENT_ROTATION === 'true') {
        const userAgent = stableUserAgent();
        await this.page.setUserAgent(userAgent);
        logger.puppeteer(`Set user agent: ${userAgent}`);
      }

      await this.page.setViewport({ width: 1366, height: 768 });

      this.page.on('error', (error) => {
        logger.error('Page error:', error);
      });

      this.page.on('pageerror', (error) => {
        logger.error('Page script error:', error);
      });

      logger.puppeteer('Browser initialized successfully');
      return true;
    } catch (error) {
      logger.error('Failed to initialize browser:', error);
      throw error;
    }
  }

  /** True when the page is on an authenticated merchant view, not the login flow. */
  async onPortal(timeout = 15000) {
    try {
      await this.page.waitForFunction(
        () => document.querySelector('[data-testid="datePicker"], .sidebar-menu-item-title'),
        { timeout }
      );
    } catch (e) {
      return false;
    }
    const url = this.page.url();
    return !url.includes('login') && !url.includes('challenge');
  }

  /**
   * Work out which login screen Grab is showing, and get past the one that has
   * no fields.
   *
   * The persistent profile (added for device-identity continuity) also makes Grab
   * remember the account: weblogin now redirects to `/merchant/saved-accounts`,
   * a "Welcome back, <email>! Ready to jump back in?" chooser with zero inputs.
   * Waiting for `input#Username` there burns 15s and throws a TimeoutError that
   * reads like a scraper break, which is exactly how the bot sat dead for days.
   *
   * Returns 'portal' (session was in fact still valid), 'password' (the chooser
   * was advanced, or we landed straight on the challenge), 'username' (fresh
   * profile, normal form) or 'unknown'.
   */
  async advanceLoginGate(timeout = 25000) {
    const deadline = Date.now() + timeout;
    let clickedContinue = false;

    while (Date.now() < deadline) {
      let state;
      try {
        state = await this.page.evaluate(() => {
          const rect = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { width: r.width, height: r.height };
          };
          const body = document.body ? document.body.innerText : '';
          return {
            url: location.href,
            passwordRect: rect('input[type="password"]'),
            usernameRect: rect('input#Username, input[name="username"], input[name="email"], input[type="email"]'),
            savedAccounts: location.pathname.includes('/saved-accounts') ||
              /ready to jump back in/i.test(body),
            onPortal: location.hostname === 'merchant.grab.com' &&
              !location.pathname.includes('login') &&
              !!document.querySelector('[data-testid="datePicker"], .sidebar-menu-item-title')
          };
        });
      } catch (e) {
        // Mid-navigation evaluation can fail; just try again.
        await sleep(500);
        continue;
      }

      // Sizes, not mere presence: the username step also ships a collapsed
      // password input (174x6), and counting that as "password step" made the
      // bot skip the username, submit a bare password and bounce back to the
      // login page. See services/loginPageState.js for the measurements.
      const gate = classifyLoginPage(state);
      if (gate === 'portal') return 'portal';
      if (gate === 'username') return 'username';
      if (gate === 'password') return 'password';

      if (gate === 'saved-accounts' && !clickedContinue) {
        logger.puppeteer('Saved-account chooser detected — clicking Continue to reach the password step');
        await this.clickButtonByText('Continue');
        clickedContinue = true;
        await sleep(1000);
        continue;
      }

      await sleep(500);
    }

    logger.puppeteer(`Login gate did not settle within ${timeout}ms (url: ${this.page.url()})`);
    return 'unknown';
  }

  /** True when the password challenge is showing a field that can be typed into. */
  async isPasswordFieldUsable() {
    const rect = await this.page.evaluate(() => {
      const input = document.querySelector('input[type="password"], input[name="password"]');
      if (!input) return null;
      const r = input.getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    return isUsableField(rect);
  }

  /**
   * Click the first field that both exists and has real size, re-querying on
   * every attempt. The Grab login SPA replaces its inputs between steps, so a
   * handle captured a second earlier is often detached by click time — the
   * query-then-click in one attempt keeps that window tiny, and the retry
   * covers the render that lands in between. Returns true if something got
   * focus, so the caller can type straight into it.
   */
  async clickUsableField(selectors, attempts = 3) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      for (const selector of selectors) {
        let handle = null;
        try {
          handle = await this.page.$(selector);
          if (!handle) continue;
          const rect = await handle.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return { width: r.width, height: r.height };
          });
          if (!isUsableField(rect)) continue;
          await handle.click();
          return true;
        } catch (e) {
          if (!/detached|not clickable|not visible/i.test(e.message || '')) {
            logger.puppeteer(`Field click failed (${selector}): ${e.message}`);
          }
        }
      }
      await sleep(400);
    }
    return false;
  }

  async saveCookies() {
    try {
      const cookies = await this.page.cookies();
      await fs.ensureDir(PROFILE_DIR);
      await fs.writeJson(COOKIE_FILE, { savedAt: new Date().toISOString(), cookies });
      logger.puppeteer(`Cached ${cookies.length} session cookies`);
    } catch (e) {
      logger.puppeteer(`Could not cache cookies: ${e.message}`);
    }
  }

  async restoreCookies() {
    try {
      if (!(await fs.pathExists(COOKIE_FILE))) return false;
      const { cookies } = await fs.readJson(COOKIE_FILE);
      if (!Array.isArray(cookies) || !cookies.length) return false;
      const now = Date.now() / 1000;
      const live = cookies.filter(c => !c.expires || c.expires === -1 || c.expires > now);
      if (!live.length) return false;
      await this.page.setCookie(...live);
      logger.puppeteer(`Restored ${live.length} cached cookies`);
      return true;
    } catch (e) {
      logger.puppeteer(`Could not restore cookies: ${e.message}`);
      return false;
    }
  }

  /**
   * Reuse an existing portal session instead of logging in again.
   *
   * Two layers, because Chromium does not always flush its cookie jar when a
   * one-shot process is torn down: the persistent profile, then a cookie snapshot
   * written at login. Both are cheap and neither can make things worse — a failed
   * check simply falls through to the normal login path.
   */
  async tryReuseSession() {
    if (process.env.REUSE_GRAB_SESSION === 'false') {
      logger.puppeteer('Session reuse disabled (REUSE_GRAB_SESSION=false)');
      return false;
    }
    const portal = 'https://merchant.grab.com/portal';
    try {
      logger.puppeteer('Checking for an existing portal session...');

      // Restore the cookie snapshot BEFORE the first navigation. Hitting weblogin
      // with no session bounces through the saved-account chooser and rotates the
      // auth token, so a restore applied after that redirect is already stale —
      // which is why every poll used to fall through to a full login.
      const restored = await this.restoreCookies();

      await this.page.goto(portal, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (await this.onPortal()) {
        return this.markSessionReused();
      }

      if (restored) {
        // The snapshot was applied but the portal still bounced us; a second
        // navigation adds nothing except another login round-trip at Grab.
        logger.puppeteer('Cached cookies did not authenticate — full login required');
      } else {
        logger.puppeteer('No live session in the profile and no cookie snapshot');
      }

      logger.puppeteer('No reusable session — performing a full login');
      return false;
    } catch (e) {
      logger.puppeteer(`Session reuse check failed, falling back to login: ${e.message}`);
      return false;
    }
  }

  markSessionReused() {
    this.isLoggedIn = true;
    this.lastActivity = Date.now();
    logger.puppeteer('Login successful (existing session reused — no device event)');
    return true;
  }

  async login(options = {}) {
    try {
      logger.puppeteer('Starting login process...');

      if (!this.page) {
        await this.initBrowser();
      }

      // Reuse the session stored in the profile before typing credentials. This is
      // what stops the device-login email flood: a valid session means no new
      // device event at Grab. Callers that have just proved the session is stale
      // (e.g. the feedback runner's overview probe) pass { force: true } to skip
      // the reuse check and go straight to credentials.
      const force = options?.force === true;
      if (force) {
        logger.puppeteer('Forced login requested — skipping session reuse');
        // Keep the device identity even though we are not reusing the session:
        // the snapshot carries the device cookie, and a cold-profile
        // login({ force: true }) must not look like a brand-new device.
        await this.restoreCookies();
      } else if (await this.tryReuseSession()) {
        return true;
      }

      const username = process.env.GRAB_USERNAME;
      const password = process.env.GRAB_PASSWORD;

      if (!username || !password) {
        throw new Error('GRAB_USERNAME and GRAB_PASSWORD environment variables are required');
      }

      logger.puppeteer('Navigating to Grab Merchant Portal...');
      const loginUrl = 'https://weblogin.grab.com/merchant/login?service_id=MEXUSERS&redirect=https%3A%2F%2Fmerchant.grab.com%2Fportal';
      await this.page.goto(loginUrl, {
        waitUntil: 'networkidle2',
        timeout: 30000
      });

      if (process.env.RANDOM_DELAYS === 'true') {
        const delay = randomDelay(
          parseInt(process.env.MIN_DELAY_MS) || 1000,
          parseInt(process.env.MAX_DELAY_MS) || 3000
        );
        await sleep(delay);
      }

      logger.puppeteer('Entering username...');
      const usernameSelectors = [
        'input#Username',
        'input[name="username"]',
        'input[name="email"]',
        'input[type="email"]',
        'input[id*="email"]',
        'input[id*="username"]',
        'input[placeholder*="username"]',
        'input[placeholder*="Username"]',
      ];

      // Which screen appears depends on what the persistent profile remembers.
      // A profile that has logged in before now gets Grab's saved-account
      // chooser, which has no inputs at all — that is not an error, it just
      // needs one click before the password challenge.
      const entry = await this.advanceLoginGate();
      logger.puppeteer(`Login gate: ${entry}`);

      if (entry === 'portal') {
        this.isLoggedIn = true;
        this.lastActivity = Date.now();
        logger.puppeteer('Login successful (portal session was still valid)');
        await this.saveCookies();
        return true;
      }

      if (entry === 'username') {
        const focused = await this.clickUsableField(usernameSelectors);
        if (!focused) {
          throw new Error('Could not find username input field');
        }

        await sleep(500);
        await this.page.keyboard.type(username, { delay: 100 });
        await sleep(randomDelay(500, 1000));

        logger.puppeteer('Clicking Continue button (step 1)...');
        await this.clickButtonByText('Continue');
      } else if (entry !== 'password') {
        // Name the real state instead of timing out on a selector that will
        // never appear, so the next failure is diagnosable from the log alone.
        const url = this.page.url();
        const snippet = await this.page.evaluate(() =>
          (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 200)
        ).catch(() => '');
        throw new Error(`Login failed - unexpected login page at ${url} (${snippet})`);
      }

      logger.puppeteer('Waiting for password challenge page...');
      // The Grab login page is an SPA: clicking Continue does not trigger a real
      // page load, so waitForNavigation always burned its full timeout. Poll for
      // the password field instead and only fall back to waiting on navigation.
      const passwordVisible = await this.isPasswordFieldUsable();

      if (!passwordVisible) {
        try {
          await this.page.waitForSelector('input[type="password"]', { visible: true, timeout: 15000 });
        } catch (navError) {
          // Fall through: the error handling below reports the real cause
          // (bad credentials surfaces as "Account Not Found" with no password field).
          logger.puppeteer('Password field did not appear, checking current page...');
        }
      }

      await sleep(randomDelay(1000, 2000));

      logger.puppeteer('Entering password...');
      const passwordSelectors = [
        'input[type="password"]',
        'input[name="password"]',
        'input[placeholder="Password"]',
        'input[placeholder*="assword"]',
        'input[id*="password"]'
      ];

      // Clicks the field instead of keeping a handle: this page re-renders
      // between the challenge appearing and the field being used, and a stale
      // handle throws "Node is detached from document" inside click().
      const passwordFocused = await this.clickUsableField(passwordSelectors);

      if (!passwordFocused) {
        // Nothing to type into. Name the actual portal state so the log points at
        // the credentials rather than at the scraper.
        const accountNotFound = await this.page.evaluate(() =>
          /account\s+not\s+found/i.test(document.body.innerText)
        );
        if (accountNotFound) {
          throw new Error('Login failed - Grab reports the username does not exist. Check GRAB_USERNAME.');
        }
        throw new Error('Login failed - no password field appeared (check credentials)');
      }

      await sleep(300);
      await this.page.keyboard.down('Control');
      await this.page.keyboard.press('a');
      await this.page.keyboard.up('Control');
      await this.page.keyboard.press('Backspace');
      await sleep(200);
      await this.page.keyboard.type(password, { delay: 80 });
      await sleep(500);

      const passwordLength = await this.page.evaluate(() => {
        const input = document.querySelector('input[type="password"]') ||
                      document.querySelector('input[name="password"]') ||
                      document.querySelector('input[placeholder="Password"]');
        return input ? input.value.length : 0;
      });

      logger.puppeteer(`Password entered: ${passwordLength} characters (expected: ${password.length})`);
      await sleep(randomDelay(1000, 2000));

      logger.puppeteer('Clicking Continue button (step 2)...');
      await this.clickButtonByText('Continue');

      logger.puppeteer('Waiting for login to complete...');
      try {
        await this.page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 });
      } catch (navError) {
        logger.puppeteer('Navigation timeout, checking if logged in...');
      }

      const currentUrl = this.page.url();
      logger.puppeteer(`Current URL after login: ${currentUrl}`);

      // A successful password submit usually lands on merchant.grab.com, but Grab
      // sometimes bounces through its saved-account chooser first (seen
      // 2026-11-25: the run typed the correct password, ended on
      // /merchant/saved-accounts, and was reported as a credentials failure).
      // Re-run the gate — it clicks Continue once and reports where we landed —
      // before concluding the password was rejected.
      let settled = !(currentUrl.includes('login') ||
        currentUrl.includes('challenge') ||
        currentUrl.includes('/saved-accounts'));

      if (!settled) {
        const gate = await this.advanceLoginGate(20000);
        logger.puppeteer(`Post-password login gate: ${gate}`);
        settled = gate === 'portal';
      }

      if (!settled) {
        logger.puppeteer('Still on login/challenge page - checking for errors...');
        const hasError = await this.page.evaluate(() => {
          const errorElements = document.querySelectorAll('[class*="error"], [class*="alert"], [class*="invalid"], [class*="message"]');
          for (const el of errorElements) {
            const text = el.textContent.toLowerCase().trim();
            if (text.includes('invalid') || text.includes('incorrect') || text.includes('wrong') || text.includes('error')) {
              return true;
            }
          }
          return false;
        });

        if (hasError) {
          throw new Error('Login failed - invalid credentials or authentication error');
        }

        // The portal renders "Account Not Found" on an unknown username. Surface that
        // directly, otherwise the failure below reads like a scraper breakage.
        const accountNotFound = await this.page.evaluate(() =>
          /account\s+not\s+found/i.test(document.body.innerText)
        );
        if (accountNotFound) {
          throw new Error('Login failed - Grab reports the username does not exist. Check GRAB_USERNAME.');
        }

        throw new Error('Login failed - still on login page (check credentials)');
      }

      this.isLoggedIn = true;
      this.lastActivity = Date.now();
      logger.puppeteer('Login successful');
      await this.saveCookies();

      await this.closePopups();

      return true;
    } catch (error) {
      logger.error('Login failed:', error);
      if (this.page) {
        try {
          // A fresh checkout has no screenshots/ dir, so the error screenshot — the
          // main diagnostic for a login failure — was silently failing to save.
          await fs.ensureDir('screenshots');
          await this.page.screenshot({ path: 'screenshots/login_error.png' });
          logger.puppeteer('Saved login error screenshot to screenshots/login_error.png');
        } catch (e) {
          logger.error('Failed to take error screenshot:', e);
        }
      }
      this.isLoggedIn = false;
      throw error;
    }
  }

  isPageValid() {
    try {
      if (!this.page || this.page.isClosed()) return false;
      this.page.url();
      return true;
    } catch (e) {
      return false;
    }
  }

  async closePopups() {
    try {
      logger.puppeteer('Checking for and closing popups...');
      await sleep(2000);

      let maxAttempts = 5;
      let attempts = 0;

      while (attempts < maxAttempts) {
        attempts++;

        const closed = await this.page.evaluate(() => {
          const closeSelectors = [
            '.dui-modal-close',
            '.dui-modal .dui-modal-close-btn',
            'button[aria-label="Close"]',
            'button[aria-label="close"]',
            '.dui-drawer .dui-drawer-close',
            '[class*="modal"] [class*="close"]',
            '[class*="popup"] [class*="close"]',
            '.dui-modal-footer button'
          ];

          for (const selector of closeSelectors) {
            const btn = document.querySelector(selector);
            if (btn && btn.offsetParent !== null) {
              btn.click();
              return true;
            }
          }

          const modal = document.querySelector('.dui-modal-mask, .dui-modal-wrap, [class*="modal-mask"]');
          if (modal && modal.offsetParent !== null) {
            const style = window.getComputedStyle(modal);
            if (style.display !== 'none' && style.visibility !== 'hidden') {
              modal.click();
              return true;
            }
          }

          const modals = document.querySelectorAll('.dui-modal, .dui-drawer, [class*="modal"], [class*="drawer"]');
          for (const m of modals) {
            if (m.offsetParent !== null) {
              const closeBtn = m.querySelector('button, [class*="close"], [class*="Close"]');
              if (closeBtn) {
                closeBtn.click();
                return true;
              }
            }
          }

          return false;
        });

        if (!closed) break;
        await sleep(1000);
      }

      logger.puppeteer(`Popup closing complete after ${attempts} attempts`);
      return true;
    } catch (error) {
      logger.puppeteer(`Error closing popups: ${error.message}`);
      return false;
    }
  }

  async clickButtonByText(text) {
    // The login SPA replaces its buttons on every step, so a handle can detach
    // between the query and the click. That is recoverable — the in-page click
    // below re-queries inside the document in one pass — so it must not throw.
    try {
      const button = await this.page.$(`button::-p-text(${text})`);
      if (button) {
        await button.click();
        return true;
      }
    } catch (error) {
      if (!/detached/i.test(error.message || '')) {
        logger.puppeteer(`Button click failed for "${text}": ${error.message}`);
      }
    }

    try {
      const clicked = await this.page.evaluate((btnText) => {
        const buttons = Array.from(document.querySelectorAll('button'));
        const targetBtn = buttons.find(btn =>
          btn.textContent.toLowerCase().trim().includes(btnText.toLowerCase())
        );
        if (targetBtn) {
          targetBtn.click();
          return true;
        }
        return false;
      }, text);

      if (!clicked) logger.puppeteer(`No button matching "${text}" found`);
      return clicked;
    } catch (error) {
      logger.error(`Failed to click button "${text}":`, error);
      throw error;
    }
  }

  async navigateToOrders() {
    try {
      logger.puppeteer('Navigating to orders section...');

      if (!this.isLoggedIn) {
        await this.login();
      }

      await this.closePopups();

      // ScreenshotService.init() creates this directory at startup, but the
      // navigation diagnostics below can run before it, so make sure it exists.
      await fs.ensureDir('screenshots');

      const currentUrl = this.page.url();
      logger.puppeteer(`Current URL: ${currentUrl}`);

      if (currentUrl.includes('/order')) {
        logger.puppeteer('Already on orders page');
        this.lastActivity = Date.now();
        return true;
      }

      await sleep(3000);

      let ordersLink = null;
      let usedSelector = '';

      try {
        ordersLink = await this.page.$('[data-testid="orderButton"]');
        if (ordersLink) {
          usedSelector = '[data-testid="orderButton"]';
          logger.puppeteer(`Found orders link with selector: ${usedSelector}`);
        }
      } catch (e) {}

      if (!ordersLink) {
        try {
          ordersLink = await this.page.evaluateHandle(() => {
            const menuItems = Array.from(document.querySelectorAll('.sidebar-menu__item'));
            return menuItems.find(item => {
              const text = item.textContent?.trim().toLowerCase() || '';
              return text.includes('orders');
            }) || null;
          });
          if (ordersLink && ordersLink.asElement) {
            usedSelector = '.sidebar-menu__item (text match)';
            logger.puppeteer(`Found orders link with selector: ${usedSelector}`);
          }
        } catch (e) {}
      }

      if (!ordersLink) {
        ordersLink = await this.page.evaluateHandle(() => {
          const titleSpans = Array.from(document.querySelectorAll('.sidebar-menu-item-title'));
          for (const span of titleSpans) {
            const text = span.textContent?.trim().toLowerCase() || '';
            if (text === 'orders') {
              let parent = span;
              while (parent && parent.tagName !== 'LI' && parent.parentElement) {
                parent = parent.parentElement;
              }
              return parent;
            }
          }
          return null;
        });
        if (ordersLink && ordersLink.asElement) {
          usedSelector = 'sidebar-menu-item-title text match';
          logger.puppeteer(`Found orders link with selector: ${usedSelector}`);
        }
      }

      if (ordersLink && ordersLink.asElement) {
        logger.puppeteer(`Clicking orders link (found via: ${usedSelector})...`);
        await ordersLink.asElement().scrollIntoView({ behavior: 'smooth', block: 'center' });
        await sleep(1000);
        await ordersLink.asElement().click();

        logger.puppeteer('Waiting for URL to change to orders page...');
        let maxWait = 30000;
        let waited = 0;
        const checkInterval = 1000;

        while (waited < maxWait) {
          await sleep(checkInterval);
          waited += checkInterval;

          const url = this.page.url();
          if (url.includes('/order')) {
            logger.puppeteer('Successfully navigated to orders page via click');
            break;
          }

          let hasOrderTable = false;
          try {
            hasOrderTable = await this.page.evaluate(() => {
              return !!document.querySelector('.dui-table-container, .dui-table-body');
            });
          } catch (e) {
            // A click-triggered navigation can tear down the execution context
            // between the URL check above and this evaluate. Not fatal: the
            // next iteration re-reads the URL and breaks once /order lands.
            if (!/Execution context was destroyed|Cannot find context/i.test(e.message || '')) {
              throw e;
            }
            logger.puppeteer('Orders navigation still in flight; retrying table check');
          }
          if (hasOrderTable) {
            logger.puppeteer('Order table found on page');
            break;
          }
        }

        const urlAfterClick = this.page.url();
        if (!urlAfterClick.includes('/order')) {
          logger.puppeteer('Click navigation did not work, trying direct URL...');
          try {
            await this.page.goto('https://merchant.grab.com/order', {
              waitUntil: 'networkidle2',
              timeout: 30000
            });
            logger.puppeteer('Direct URL navigation to orders completed');
          } catch (e) {
            logger.puppeteer('Direct navigation timed out');
          }
        }

        logger.puppeteer('Waiting for orders page to render...');
        await sleep(5000);

        const pageContent = await this.page.evaluate(() => {
          return {
            url: window.location.href,
            hasSidebar: !!document.querySelector('.sidebar-menu'),
            hasTable: !!document.querySelector('.dui-table-container, .dui-table-body'),
            hasTabs: !!document.querySelector('.dui-tabs')
          };
        });
        logger.puppeteer(`Page content check: url=${pageContent.url}, hasSidebar=${pageContent.hasSidebar}, hasTable=${pageContent.hasTable}, hasTabs=${pageContent.hasTabs}`);

        try {
          await this.page.waitForSelector('.sidebar-menu, .dui-table-container', { timeout: 20000 });
          logger.puppeteer('Orders page elements detected');
        } catch (e) {
          logger.puppeteer('Orders page elements not found, taking screenshot...');
          await this.page.screenshot({ path: 'screenshots/debug-orders-page-load.png', fullPage: true });
          logger.puppeteer('Debug screenshot saved');
        }

        this.lastActivity = Date.now();
        logger.puppeteer(`Successfully navigated to orders section`);
        logger.puppeteer(`Current URL: ${this.page.url()}`);
        return true;
      } else {
        const pageTitle = await this.page.title();
        const sidebarContent = await this.page.evaluate(() => {
          const sidebar = document.querySelector('.sidebar-menu, .menu-items-container, nav');
          return sidebar ? sidebar.textContent.trim().substring(0, 500) : 'No sidebar found';
        });
        logger.puppeteer(`Page title: ${pageTitle}`);
        logger.puppeteer(`Sidebar content: ${sidebarContent}`);
        await this.page.screenshot({ path: 'screenshots/debug-orders-nav.png', fullPage: true });
        logger.puppeteer('Debug screenshot saved to screenshots/debug-orders-nav.png');
        throw new Error('Could not find orders navigation link');
      }
    } catch (error) {
      logger.error('Failed to navigate to orders:', error);
      throw error;
    }
  }

  async navigateToHistoryTab() {
    try {
      logger.puppeteer('Navigating to History tab...');

      if (!this.isPageValid()) {
        throw new Error('Page is not valid, cannot navigate to History tab');
      }

      await sleep(3000);

      const historyTabClicked = await this.page.evaluate(() => {
        const allTabs = document.querySelectorAll('[role="tab"], .dui-tabs-tab-btn, [data-node-key]');
        for (const tab of allTabs) {
          const text = tab.textContent?.trim();
          const nodeKey = tab.getAttribute('data-node-key');
          if ((text === 'History' && tab.childElementCount === 0) || nodeKey === 'history') {
            tab.click();
            return { clicked: true, strategy: text === 'History' ? 'text match' : 'data-node-key' };
          }
        }

        const allElements = document.querySelectorAll('*');
        for (const el of allElements) {
          const text = el.textContent?.trim();
          if (text === 'History' && el.childElementCount === 0) {
            el.click();
            return { clicked: true, strategy: 'direct text match' };
          }
        }

        return { clicked: false, strategy: 'none' };
      });

      logger.puppeteer(`History tab click result: ${JSON.stringify(historyTabClicked)}`);

      if (historyTabClicked.clicked) {
        logger.puppeteer(`History tab clicked (strategy: ${historyTabClicked.strategy})`);

        try {
          await this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 });
        } catch (e) {
        }

        await sleep(3000);

        if (!this.isPageValid()) {
          throw new Error('Page became invalid after History tab navigation');
        }

        this.lastActivity = Date.now();
        logger.puppeteer('Successfully navigated to History tab');
        return true;
      } else {
        logger.puppeteer('History tab not found, continuing anyway');
        this.lastActivity = Date.now();
        return true;
      }
    } catch (error) {
      logger.error('Failed to navigate to History tab:', error);
      throw error;
    }
  }

  async isSessionValid() {
    try {
      if (!this.page || !this.isLoggedIn) {
        return false;
      }

      if (this.lastActivity && (Date.now() - this.lastActivity) > this.sessionTimeout) {
        logger.puppeteer('Session timeout detected');
        return false;
      }

      const currentUrl = this.page.url();
      if (currentUrl.includes('login') || currentUrl.includes('signin')) {
        logger.puppeteer('Redirected to login page - session invalid');
        return false;
      }

      return true;
    } catch (error) {
      logger.error('Error checking session validity:', error);
      return false;
    }
  }

  async logoutFromPortal() {
    try {
      logger.puppeteer('Logging out from Grab Merchant Portal...');

      if (!this.isPageValid()) {
        logger.puppeteer('Page is not valid, skipping logout');
        return false;
      }

      await this.closePopups();

      const settingsBtn = await this.page.$('button.dui-btn.dui-btn-circle.dui-btn-default.dui-btn-icon-only');
      if (settingsBtn) {
        await settingsBtn.click();
        logger.puppeteer('Settings dropdown opened');
        await sleep(1000);

        const logoutBtn = await this.page.$('[data-testid="btnLogOut"]');
        if (logoutBtn) {
          await logoutBtn.click();
          logger.puppeteer('Logout button clicked');
          await sleep(3000);
          this.isLoggedIn = false;
          this.lastActivity = null;
          logger.puppeteer('Logged out from Grab Merchant Portal successfully');
          return true;
        } else {
          logger.puppeteer('Logout button not found in settings dropdown');
        }
      } else {
        logger.puppeteer('Settings button not found in sidebar');
      }

      return false;
    } catch (error) {
      logger.error('Failed to logout from portal:', error);
      return false;
    }
  }

  async refreshSession() {
    try {
      if (!this.page) {
        return false;
      }

      logger.puppeteer('Refreshing session...');
      await this.page.reload({ waitUntil: 'networkidle2' });
      this.lastActivity = Date.now();
      return true;
    } catch (error) {
      logger.error('Failed to refresh session:', error);
      return false;
    }
  }

  async close() {
    try {
      if (this.browser) {
        await this.browser.close();
        this.browser = null;
        this.page = null;
        this.isLoggedIn = false;
        logger.puppeteer('Browser closed successfully');
      }
    } catch (error) {
      logger.error('Error closing browser:', error);
    }
  }

  async cleanup() {
    return this.close();
  }

  getPage() {
    return this.page;
  }

  getBrowser() {
    return this.browser;
  }
}

module.exports = GrabBot;
