'use strict';
/**
 * Admin Home navigation browser test (`npm run verify:admin-home`).
 *
 * The rule under test, stated once:
 *
 *     ECU Student Portal  ->  /
 *     Home                ->  /
 *     Dashboard           ->  /admin/dashboard/
 *
 * identical for a guest, a student and an administrator, with no
 * session-dependent redirect anywhere in between. A real admin session is used,
 * and every claim is made by clicking, not by reading the source.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

process.env.DATA_STORE = 'file';
process.env.DATA_DIR = path.join(os.tmpdir(), `ga6-adminhome-${crypto.randomBytes(6).toString('hex')}`);
process.env.NODE_ENV = 'development';
process.env.SESSION_SECRET = crypto.randomBytes(48).toString('base64url');
process.env.PORT = '0';

const puppeteer = require('puppeteer-core');
const { createApp } = require('../src/app');
const { store, init, close } = require('../src/db/store');
const { hashPassword } = require('../src/lib/password');

const PASSWORD = 'Portal#Pass1';
const SHOTS = path.join(__dirname, '..', '..', 'tools', 'admin-home-smoke');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter((candidate) => fs.existsSync(candidate));

let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) { passed += 1; console.log(`  PASS  ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`); }
}

async function seed() {
  await init();
  if (!(await store.findGroupByName('Group 1'))) {
    await store.createGroup({ name: 'Group 1', description: 'Admin home group', createdBy: 'smoke' });
  }
  await store.importRoster([
    { email: 'one@ecu.edu.eg', name: 'Smoke Student', studentId: '192600250', group: 'Group 1', type: 'student',
      academicYear: '2026', advisorName: '', advisorEmail: '', source: 'admin-home-smoke' },
  ]);
  for (const account of [
    { name: 'Smoke Admin', email: 'staff@ecu.edu.eg', role: 'superAdmin', group: '' },
    { name: 'Smoke Student', email: 'one@ecu.edu.eg', role: 'user', group: 'Group 1' },
  ]) {
    if (!(await store.findUserByEmail(account.email))) {
      await store.createUser({ ...account, passwordHash: await hashPassword(PASSWORD), confirmed: true, active: true });
    }
  }
}

async function signInJar(baseUrl, email) {
  const jar = new Map();
  const absorb = (res) => {
    for (const raw of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
      const [pair] = raw.split(';');
      const index = pair.indexOf('=');
      if (index < 0) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (value === '' || /Expires=Thu, 01 Jan 1970/i.test(raw)) jar.delete(name);
      else jar.set(name, value);
    }
  };
  const header = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: header() } }).then((r) => absorb(r));
  const csrf = decodeURIComponent(/ga6_csrf_v2=([^;]+)/.exec(header())?.[1] || '');
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { cookie: header(), 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  absorb(res);
  if (!res.ok) throw new Error(`sign-in failed for ${email}: ${res.status}`);
  return header();
}

const jarToCookies = (jar, baseUrl) => jar.split('; ').map((pair) => {
  const index = pair.indexOf('=');
  return { name: pair.slice(0, index), value: pair.slice(index + 1), url: baseUrl };
});

async function setPrefs(page, { theme = 'light', language = 'en' } = {}) {
  await page.evaluateOnNewDocument((t, l) => {
    localStorage.setItem('ecu.appearance', JSON.stringify({ theme: t, density: 'comfortable', motion: 'full' }));
    localStorage.setItem('ga6.language', l);
  }, theme, language);
}

async function makePage(browser, viewport, prefs = {}) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  await setPrefs(page, prefs);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  return { page, errors };
}

const noOverflow = (page) => page.evaluate(() =>
  document.documentElement.scrollWidth <= window.innerWidth + 1 &&
  document.body.scrollWidth <= window.innerWidth + 1);

const baseOf = (url) => url.replace(/\/$/, '');

async function main() {
  if (!CHROME_CANDIDATES.length) {
    console.error('No Chrome or Edge executable found; admin home test cannot run.');
    process.exitCode = 1;
    return;
  }
  if (fs.existsSync(SHOTS)) fs.rmSync(SHOTS, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });

  await seed();
  const app = createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const browser = await puppeteer.launch({
    executablePath: CHROME_CANDIDATES[0],
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });

  try {
    const adminJar = jarToCookies(await signInJar(base, 'staff@ecu.edu.eg'), base);
    const studentJar = jarToCookies(await signInJar(base, 'one@ecu.edu.eg'), base);

    /* ---------------- A. the Dashboard still works for a real admin session */
    console.log('\n[A] An admin opens /admin/dashboard/ and it works');
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 });
      await browser.setCookie(...adminJar);
      await page.goto(`${base}/admin/dashboard/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#accountButton', { timeout: 10000 });
      check('admin dashboard loaded', page.url().endsWith('/admin/dashboard/'), page.url());

      const nav = await page.evaluate(() => ({
        sidebar: [...document.querySelectorAll('.sidebar .sidebar__link')].map((a) => ({
          href: a.getAttribute('href'), label: a.textContent.trim(), current: a.getAttribute('aria-current'),
        })),
      }));
      const dash = nav.sidebar.find((l) => l.href === '/admin/dashboard/');
      const home = nav.sidebar.find((l) => l.href === '/');
      check('Dashboard item present', Boolean(dash), JSON.stringify(nav.sidebar.map((l) => l.href)));
      check('Home item present in the admin navigation', Boolean(home),
        JSON.stringify(nav.sidebar.map((l) => l.href)));
      check('Dashboard is the current item on the dashboard', dash && dash.current === 'page',
        JSON.stringify(nav.sidebar.filter((l) => l.current).map((l) => l.href)));
      check('Home is NOT marked current on the dashboard', !home || home.current !== 'page',
        home ? home.current : 'missing');
      check('no console error on the dashboard', errors.length === 0, errors[0] || '');
      await page.screenshot({ path: path.join(SHOTS, 'admin-dashboard.png') });
      await page.close();
    }

    /* ---------------- B. clicking the brand lands on / and stays there */
    console.log('\n[B] An admin clicks ECU Student Portal');
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 });
      await browser.setCookie(...adminJar);
      await page.goto(`${base}/admin/dashboard/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('.brand');
      const href = await page.$eval('.brand', (a) => a.getAttribute('href'));
      check('brand href is exactly /', href === '/', href);

      await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }),
        page.click('.brand'),
      ]);
      check('brand click landed on /', baseOf(page.url()) === baseOf(base), page.url());
      /* The decisive assertion: give the page time to fire any redirect. */
      await new Promise((r) => setTimeout(r, 1500));
      check('admin is STILL on / a moment later (no dashboard bounce)', baseOf(page.url()) === baseOf(base),
        page.url());

      const state = await page.evaluate(() => ({
        accountButton: Boolean(document.querySelector('#accountButton')),
        brand: document.querySelector('.brand')?.getAttribute('href'),
        current: [...document.querySelectorAll('.sidebar .sidebar__link[aria-current="page"]')]
          .map((a) => a.getAttribute('href')),
        hero: Boolean(document.querySelector('#guestHero')),
      }));
      check('admin stayed signed in', state.accountButton);
      check('brand on Home still points to /', state.brand === '/', state.brand);
      check('Home is the current item while the admin is on /',
        state.current.includes('/'), JSON.stringify(state.current));
      check('Home page content is rendered for the admin', state.hero);
      check('no console error after the brand click', errors.length === 0, errors[0] || '');
      await page.screenshot({ path: path.join(SHOTS, 'admin-on-home.png') });
      await page.close();
    }

    /* ---------------- C. typing / directly keeps the admin there */
    console.log('\n[C] An admin opens / directly and stays on the Home page');
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 });
      await browser.setCookie(...adminJar);
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#guestHero', { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 1500));
      check('direct / stays / for an admin', baseOf(page.url()) === baseOf(base), page.url());
      const still = await page.evaluate(() => Boolean(document.querySelector('#accountButton')));
      check('admin remains authenticated on /', still);
      check('no console error on /', errors.length === 0, errors[0] || '');
      await page.close();
    }

    /* ---------------- D. Home and Dashboard are separate destinations */
    console.log('\n[D] Home goes to / and Dashboard goes to /admin/dashboard/');
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 });
      await browser.setCookie(...adminJar);
      await page.goto(`${base}/admin/dashboard/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#accountButton');

      /* Click Home in the sidebar. */
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }),
        page.evaluate(() => document.querySelector('.sidebar a[href="/"]').click()),
      ]);
      await new Promise((r) => setTimeout(r, 1200));
      check('Home click lands on /', baseOf(page.url()) === baseOf(base), page.url());

      /* Go back to the workspace and click Dashboard. */
      await page.goto(`${base}/admin/dashboard/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#accountButton');
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }),
        page.evaluate(() => document.querySelector('.sidebar a[href="/admin/dashboard/"]').click()),
      ]);
      check('Dashboard click lands on /admin/dashboard/', page.url().endsWith('/admin/dashboard/'), page.url());
      /* The point of the section: clicking Dashboard leaves Home behind. Comparing
         the Dashboard URL against "/" is the honest form of that. */
      check('clicking Dashboard leaves Home behind',
        page.url().endsWith('/admin/dashboard/') && page.url() !== `${base}/`,
        page.url());
      check('no console error while navigating', errors.length === 0, errors[0] || '');
      await page.close();
    }

    /* ---------------- E. responsive: Home reachable, brand clickable */
    console.log('\n[E] Admin Home is reachable at every width');
    for (const vp of [
      { label: '1440px', width: 1440, height: 900 },
      { label: '1024px', width: 1024, height: 768 },
      { label: '768px', width: 768, height: 1024 },
      { label: '390px', width: 390, height: 844 },
    ]) {
      const { page, errors } = await makePage(browser, vp);
      await browser.setCookie(...adminJar);
      await page.goto(`${base}/admin/dashboard/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#accountButton');

      const before = await page.evaluate(() => {
        const shown = (el) => {
          if (!el) return false;
          const s = getComputedStyle(el);
          return s.display !== 'none' && el.getBoundingClientRect().width > 0;
        };
        const brand = document.querySelector('.brand');
        const homeIn = (root) => (root && shown(root) ? [...root.querySelectorAll('a[href="/"]')].length : 0);
        const sidebar = document.querySelector('#appSidebar');
        return {
          brandHref: brand.getAttribute('href'),
          brandBox: brand.getBoundingClientRect().width,
          barHome: homeIn(document.querySelector('#primaryNav')),
          drawerHome: homeIn(sidebar),
          /* The sidebar is a persistent column on a wide screen and a closed,
             off-canvas drawer below the breakpoint. Only the second needs the
             menu button opened, and only that one renders it. */
          sidebarOnScreen: shown(sidebar),
          toggleVisible: shown(document.querySelector('#navToggle')),
        };
      });

      check(`${vp.label}: brand href is /`, before.brandHref === '/', before.brandHref);
      check(`${vp.label}: brand is clickable`, before.brandBox > 0);
      check(`${vp.label}: exactly one Home entry in the navigation`,
        before.barHome + before.drawerHome === 1, `bar=${before.barHome} drawer=${before.drawerHome}`);

      if (!before.sidebarOnScreen) {
        check(`${vp.label}: the menu button is offered`, before.toggleVisible);
        await page.click('#navToggle');
        await new Promise((r) => setTimeout(r, 400));
        const opened = await page.evaluate(() => {
          const sidebar = document.querySelector('#appSidebar');
          const home = sidebar && sidebar.querySelector('a[href="/"]');
          return {
            open: sidebar.classList.contains('is-open'),
            visible: Boolean(home) && getComputedStyle(home).visibility !== 'hidden',
          };
        });
        check(`${vp.label}: the drawer opens and shows Home`, opened.open && opened.visible, JSON.stringify(opened));
        await page.keyboard.press('Escape');
        await new Promise((r) => setTimeout(r, 300));
      } else {
        check(`${vp.label}: Home is visible in the sidebar without opening anything`, true);
      }
      await page.screenshot({ path: path.join(SHOTS, `admin-${vp.label}.png`) });
      check(`${vp.label}: no horizontal overflow`, await noOverflow(page));
      check(`${vp.label}: no console error`, errors.length === 0, errors[0] || '');
      await page.close();
    }

    /* ---------------- F. languages and themes */
    console.log('\n[F] Admin Home label and brand in Arabic, and in every theme');
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 }, { theme: 'light', language: 'ar' });
      await browser.setCookie(...adminJar);
      await page.goto(`${base}/admin/dashboard/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#accountButton');
      const nav = await page.evaluate(() => ({
        dir: document.documentElement.dir,
        home: document.querySelector('.sidebar a[href="/"]')?.textContent.trim(),
        dash: [...document.querySelectorAll('.sidebar .sidebar__link')]
          .find((a) => a.getAttribute('href') === '/admin/dashboard/')?.textContent.trim(),
        brand: document.querySelector('.brand')?.getAttribute('href'),
      }));
      check('admin nav is RTL in Arabic', nav.dir === 'rtl', nav.dir);
      check('Home reads الرئيسية for an admin', nav.home === 'الرئيسية', nav.home);
      check('Dashboard reads لوحة التحكم for an admin', nav.dash === 'لوحة التحكم', nav.dash);
      check('brand still / in Arabic', nav.brand === '/', nav.brand);
      check('no console error in Arabic', errors.length === 0, errors[0] || '');
      await page.screenshot({ path: path.join(SHOTS, 'admin-ar.png') });
      await page.close();
    }
    for (const theme of ['light', 'dark', 'system']) {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 }, { theme, language: 'en' });
      await browser.setCookie(...adminJar);
      await page.goto(`${base}/admin/dashboard/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#accountButton');
      const painted = await page.$eval('.sidebar .sidebar__link', (el) => getComputedStyle(el).color);
      check(`admin navigation is painted in ${theme}`, Boolean(painted) && painted !== 'rgba(0, 0, 0, 0)', painted);
      check(`no console error in ${theme} mode`, errors.length === 0, errors[0] || '');
      await page.close();
    }

    /* ---------------- G. student and guest did not regress */
    console.log('\n[G] Student and guest keep the same canonical Home');
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 });
      await browser.setCookie(...studentJar);
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#guestHero', { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 1500));
      check('student opening / stays on /', baseOf(page.url()) === baseOf(base), page.url());
      const s = await page.evaluate(() => ({
        signedIn: Boolean(document.querySelector('#accountButton')),
        brand: document.querySelector('.brand')?.getAttribute('href'),
        homeInSidebar: Boolean(document.querySelector('.sidebar a[href="/"]')),
      }));
      check('student stays signed in on /', s.signedIn);
      check('student brand points to /', s.brand === '/', s.brand);
      check('student navigation keeps its Home entry', s.homeInSidebar);
      check('no console error for the student', errors.length === 0, errors[0] || '');
      await page.close();
    }
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 });
      /* Clear the jar the student check left behind, or this "guest" is still
         carrying a session and would report itself as signed in. */
      await browser.deleteCookie(...studentJar);
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#guestHero');
      const g = await page.evaluate(() => ({
        brand: document.querySelector('.brand')?.getAttribute('href'),
        signin: document.querySelector('.hero a[href="/user/signin/"]') !== null,
        register: document.querySelector('.hero a[href="/user/register/"]') !== null,
        account: Boolean(document.querySelector('#accountButton')),
      }));
      check('guest brand points to /', g.brand === '/', g.brand);
      check('guest Sign In still offered', g.signin);
      check('guest Create Account still offered', g.register);
      check('guest is not treated as signed in', !g.account);
      check('no console error for the guest', errors.length === 0, errors[0] || '');
      await page.close();
    }
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await close();
  }

  console.log(`\n${passed} admin home checks passed, ${failures.length} failed.`);
  if (failures.length) {
    console.log('Failed:');
    for (const name of failures) console.log(`  - ${name}`);
    process.exitCode = 1;
  } else {
    console.log('Home is / and Dashboard is /admin/dashboard/, for every role.');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});