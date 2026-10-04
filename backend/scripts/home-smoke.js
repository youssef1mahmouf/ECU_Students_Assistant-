'use strict';
/**
 * Home page + Assistant naming browser test (`npm run verify:home`).
 *
 * Asserts the contract this task is about, in a real browser:
 *   - / is the canonical Home, it stays public, and it is not a second site
 *   - the ECU brand is always a link to /, for guest, student and admin
 *   - every Home navigation entry points at / and is marked current on /
 *   - no user-facing string still says "Assessment"
 *   - the existing Home sections and CTAs are all still there
 *   English + Arabic, LTR + RTL, light/dark/system, 1440/1024/768/390.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

process.env.DATA_STORE = 'file';
process.env.DATA_DIR = path.join(os.tmpdir(), `ga6-home-${crypto.randomBytes(6).toString('hex')}`);
process.env.NODE_ENV = 'development';
process.env.SESSION_SECRET = crypto.randomBytes(48).toString('base64url');
process.env.PORT = '0';

const puppeteer = require('puppeteer-core');
const { createApp } = require('../src/app');
const { store, init, close } = require('../src/db/store');
const { hashPassword } = require('../src/lib/password');

const PASSWORD = 'Portal#Pass1';
const SHOTS = path.join(__dirname, '..', '..', 'tools', 'home-smoke');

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
    await store.createGroup({ name: 'Group 1', description: 'Home smoke group', createdBy: 'smoke' });
  }
  await store.importRoster([
    { email: 'one@ecu.edu.eg', name: 'Smoke Student', studentId: '192600250', group: 'Group 1', type: 'student',
      academicYear: '2026', advisorName: '', advisorEmail: '', source: 'home-smoke' },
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

/** Signs in through the real API, so the jar is exactly what a browser gets. */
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

function jarToCookies(jar, baseUrl) {
  return jar.split('; ').map((pair) => {
    const index = pair.indexOf('=');
    return { name: pair.slice(0, index), value: pair.slice(index + 1), url: baseUrl };
  });
}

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

const WIDTHS = [
  { label: '1440px', width: 1440, height: 900 },
  { label: '1024px', width: 1024, height: 768 },
  { label: '768px', width: 768, height: 1024 },
  { label: '390px', width: 390, height: 844 },
];

async function main() {
  if (!CHROME_CANDIDATES.length) {
    console.error('No Chrome or Edge executable found; home browser test cannot run.');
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

  /* Every assertion about visible wording lives here, so "no user-facing
     Assessment" is checked as text actually rendered, not as a grep. */
  const FORBIDDEN = ['assessment', 'assessments', 'تقييم', 'التقييمات'];

  const visibleText = (page) => page.evaluate(() => {
    const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const parts = [];
    let node = walk.nextNode();
    while (node) {
      const parent = node.parentElement;
      if (parent && !skip.has(parent.tagName) && parent.offsetParent !== null) {
        parts.push(node.nodeValue.trim());
      }
      node = walk.nextNode();
    }
    return parts.filter(Boolean).join(' | ');
  });

  try {
    /* ------------------------------------------------- [1] guest sees Home */
    console.log('\n[1] A guest opens / and gets the Home page, not a sign-in wall');
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 }, { theme: 'light', language: 'en' });
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#guestHero');
      check('guest is not redirected away from /', page.url().replace(/\/$/, '') === base.replace(/\/$/, ''), page.url());

      const facts = await page.evaluate(() => ({
        title: document.title,
        h1: document.querySelector('h1')?.textContent.trim(),
        eyebrow: document.querySelector('.hero .eyebrow')?.textContent.trim(),
        sections: [...document.querySelectorAll('main h2')].map((h) => h.textContent.trim()),
        brand: document.querySelector('.brand')?.getAttribute('href'),
        navLinks: [...document.querySelectorAll('#primaryNav .topnav__link')].map((a) => ({
          href: a.getAttribute('href'), label: a.textContent.trim(), current: a.getAttribute('aria-current'),
        })),
        heroCtas: [...document.querySelectorAll('.hero a.btn')].map((a) => a.getAttribute('href')),
        viewAll: document.querySelector('a[href="/guest/assessments/"].small')?.getAttribute('href'),
      }));
      check('document title names Home', /^Home\s·/.test(facts.title), facts.title);
      check('hero eyebrow says ECU Students Assistant', /Students Assistant/.test(facts.eyebrow || ''), facts.eyebrow);
      check('hero heading says assistant space', /assistant space/i.test(facts.h1 || ''), facts.h1);
      check('ECU brand links to /', facts.brand === '/', facts.brand);
      check('exactly one Home item in the top navigation',
        facts.navLinks.filter((l) => l.href === '/').length === 1, JSON.stringify(facts.navLinks));
      check('Home is the label the user reads', facts.navLinks.some((l) => /home/i.test(l.label)),
        facts.navLinks.map((l) => l.label).join(' | '));
      check('Home is marked current on /', facts.navLinks.some((l) => l.href === '/' && l.current === 'page'),
        JSON.stringify(facts.navLinks.map((l) => [l.href, l.current])));
      check('Home CTAs still point at the auth pages',
        facts.heroCtas.includes('/user/signin/') && facts.heroCtas.includes('/user/register/'),
        facts.heroCtas.join(' '));
      check('latest-published section kept its "View all" link', facts.viewAll === '/guest/assessments/', facts.viewAll);
      check('Home keeps its sections', facts.sections.length >= 3, facts.sections.join(' / '));

      const text = await visibleText(page);
      const leaked = FORBIDDEN.filter((word) => text.toLowerCase().includes(word));
      check('no user-facing "Assessment" anywhere on Home', leaked.length === 0, leaked.join(', '));
      check('no console error on Home', errors.length === 0, errors[0] || '');
      await page.screenshot({ path: path.join(SHOTS, 'home-en-1440.png') });
      await page.close();
    }

    /* --------------------------------------- [2] Home content still loads */
    console.log('\n[2] Home still loads its real, API-backed sections');
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 }, { theme: 'light', language: 'en' });
      await page.goto(`${base}/?preview=visitor`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#publicGroups');
      await new Promise((r) => setTimeout(r, 900));
      const content = await page.evaluate(() => ({
        groups: document.querySelectorAll('#publicGroups .card').length,
        groupsText: document.querySelector('#publicGroups')?.textContent.trim(),
        latest: document.querySelector('#publicAssessments')?.textContent.trim(),
      }));
      check('Groups section rendered from the API', content.groups >= 1, `${content.groups} card(s)`);
      check('the real group name is shown, not invented', /Group 1/.test(content.groupsText || ''),
        (content.groupsText || '').slice(0, 80));
      check('latest-published region resolved (empty state is fine)',
        Boolean(content.latest), 'no region content');
      check('no console error while loading Home data', errors.length === 0, errors[0] || '');
      await page.close();
    }

    /* ----------------------------------------------- [3] Arabic / RTL Home */
    console.log('\n[3] Home in Arabic (RTL): Assistant wording, brand and Home item');
    {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 }, { theme: 'light', language: 'ar' });
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#guestHero');
      const facts = await page.evaluate(() => ({
        dir: document.documentElement.dir,
        title: document.title,
        brand: document.querySelector('.brand')?.getAttribute('href'),
        nav: [...document.querySelectorAll('#primaryNav .topnav__link')].map((a) => ({
          href: a.getAttribute('href'), label: a.textContent.trim(), current: a.getAttribute('aria-current'),
        })),
      }));
      check('document direction is RTL in Arabic', facts.dir === 'rtl', facts.dir);
      check('Arabic document title names Home', facts.title.startsWith('الرئيسية'), facts.title);
      check('brand still links to / in Arabic', facts.brand === '/', facts.brand);
      check('Home reads الرئيسية in Arabic', facts.nav.some((l) => l.label.includes('الرئيسية')),
        facts.nav.map((l) => l.label).join(' | '));
      check('Assistant reads المساعد in Arabic', facts.nav.some((l) => l.label.includes('المساعد')),
        facts.nav.map((l) => l.label).join(' | '));
      check('Home marked current in RTL too', facts.nav.some((l) => l.href === '/' && l.current === 'page'),
        JSON.stringify(facts.nav.map((l) => [l.href, l.current])));

      const text = await visibleText(page);
      const leaked = FORBIDDEN.filter((word) => text.includes(word));
      check('no Arabic "التقييم" left on Home', leaked.length === 0, leaked.join(', '));
      check('no console error in Arabic', errors.length === 0, errors[0] || '');
      await page.screenshot({ path: path.join(SHOTS, 'home-ar-1440.png') });
      await page.close();
    }

    /* ------------------------------------ [4] student and admin: brand -> / */
    console.log('\n[4] Student and admin: the brand and Home both point to /');
    const studentJar = jarToCookies(await signInJar(base, 'one@ecu.edu.eg'), base);
    const adminJar = jarToCookies(await signInJar(base, 'staff@ecu.edu.eg'), base);

    for (const [label, url, jar, expectNav] of [
      ['student', '/user/', studentJar, '/user/library/'],
      ['admin', '/admin/dashboard/', adminJar, '/admin/accounts/'],
    ]) {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 }, { theme: 'light', language: 'en' });
      await browser.setCookie(...jar);
      await page.goto(`${base}${url}`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#accountButton', { timeout: 10000 });
      const facts = await page.evaluate(() => ({
        brand: document.querySelector('.brand')?.getAttribute('href'),
        homeItems: [...document.querySelectorAll('#primaryNav .topnav__link')]
          .filter((a) => a.getAttribute('href') === '/'),
        nav: [...document.querySelectorAll('#primaryNav .topnav__link')].map((a) => a.getAttribute('href')),
        account: Boolean(document.querySelector('#accountButton')),
      }));
      check(`${label}: still signed in (no unexpected logout)`, facts.account);
      check(`${label}: ECU brand points to /`, facts.brand === '/', facts.brand);
      check(`${label}: at most one Home entry in the top navigation`,
        facts.homeItems.length <= 1, JSON.stringify(facts.homeItems));
      check(`${label}: ${label} navigation still works`, facts.nav.includes(expectNav), facts.nav.join(' '));
      check(`${label}: no console error`, errors.length === 0, errors[0] || '');
      await page.screenshot({ path: path.join(SHOTS, `home-${label}-nav.png`) });
      await page.close();
      /* Clear the jar so the admin check below is not still signed in as the
         student. deleteCookie needs the same fields setCookie used. */
      await browser.deleteCookie(...jar);
    }

    /* ------------------------------------------- [5] responsive + drawer */
    console.log('\n[5] Responsive: Home available, brand clickable, no overflow, no duplicates');
    for (const vp of WIDTHS) {
      const { page, errors } = await makePage(browser, vp, { theme: 'light', language: 'en' });
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#guestHero');
      const facts = await page.evaluate(() => {
        const brand = document.querySelector('.brand');
        const box = brand.getBoundingClientRect();
        /* `offsetParent` is null for any position:fixed element, and the drawer is
           fixed, so visibility is read from the computed style instead. */
        const displayed = (el) => {
          if (!el) return false;
          const s = getComputedStyle(el);
          return s.display !== 'none' && el.getBoundingClientRect().width > 0;
        };
        const visible = (el) => Boolean(el) && displayed(el) && getComputedStyle(el).visibility !== 'hidden';
        const topnav = document.querySelector('#primaryNav');
        const sidebar = document.querySelector('#appSidebar');
        /* Count Home entries the reader can reach: the bar above the breakpoint,
           the drawer below it. A closed drawer still counts - it is opened by
           the menu button - but a display:none one must not, or a hidden
           duplicate would read as a second Home. */
        const homeIn = (root) => (root && displayed(root)
          ? [...root.querySelectorAll('a[href="/"]')].filter(visible).length : 0);
        const homeCountIn = (root) => (root && displayed(root)
          ? [...root.querySelectorAll('a[href="/"]')].length : 0);
        return {
          brandHref: brand.getAttribute('href'),
          brandClickable: box.width > 0 && box.height > 0 && getComputedStyle(brand).pointerEvents !== 'none',
          brandVisible: getComputedStyle(brand).visibility === 'visible',
          barHome: homeIn(topnav),
          drawerHome: homeCountIn(sidebar),
          topnavShown: displayed(topnav),
          hasToggle: Boolean(document.querySelector('#navToggle')),
        };
      });
      check(`${vp.label}: brand is a visible, clickable link to /`,
        facts.brandHref === '/' && facts.brandClickable && facts.brandVisible, facts.brandHref);
      check(`${vp.label}: no horizontal overflow`, await noOverflow(page));
      check(`${vp.label}: no console error`, errors.length === 0, errors[0] || '');

      const totalHome = facts.barHome + facts.drawerHome;
      check(`${vp.label}: exactly one reachable Home item`,
        totalHome === 1, `bar=${facts.barHome} drawer=${facts.drawerHome}`);

      /* Below the breakpoint the bar navigation is gone, so the drawer has to
         carry Home - and the menu button has to actually open it. */
      if (!facts.topnavShown) {
        check(`${vp.label}: drawer offers Home`, facts.drawerHome === 1, `drawer=${facts.drawerHome}`);
        await page.click('#navToggle');
        await new Promise((r) => setTimeout(r, 400));
        const opened = await page.evaluate(() => {
          const sidebar = document.querySelector('#appSidebar');
          const home = sidebar && sidebar.querySelector('a[href="/"]');
          if (!home) return { open: false, visibleHome: false };
          const s = getComputedStyle(home);
          return {
            open: sidebar.classList.contains('is-open'),
            visibleHome: s.visibility !== 'hidden' && home.getBoundingClientRect().width > 0,
            label: home.textContent.trim(),
          };
        });
        check(`${vp.label}: the menu button opens the drawer`, opened.open);
        check(`${vp.label}: Home is visible once the drawer is open`,
          opened.visibleHome, JSON.stringify(opened));
        await page.screenshot({ path: path.join(SHOTS, `home-${vp.label}-drawer.png`) });
        await page.keyboard.press('Escape');
        await new Promise((r) => setTimeout(r, 300));
      }
      await page.screenshot({ path: path.join(SHOTS, `home-${vp.label}.png`) });
      await page.close();
    }

    /* ------------------------------------------------------- [6] themes */
    console.log('\n[6] Home in light, dark and system');
    for (const theme of ['light', 'dark', 'system']) {
      const { page, errors } = await makePage(browser, { width: 1024, height: 768 }, { theme, language: 'en' });
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('.hero');
      const painted = await page.evaluate(() => {
        const card = document.querySelector('#publicGroups .card') || document.querySelector('.hero');
        const s = getComputedStyle(card);
        return { bg: s.backgroundColor, colour: s.color };
      });
      check(`Home is painted in ${theme}`, painted.bg !== 'rgba(0, 0, 0, 0)', painted.bg);
      check(`no console error in ${theme} mode`, errors.length === 0, errors[0] || '');
      await page.screenshot({ path: path.join(SHOTS, `home-${theme}.png`) });
      await page.close();
    }
} finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await close();
  }

  console.log(`\n${passed} home checks passed, ${failures.length} failed.`);
  if (failures.length) {
    console.log('Failed:');
    for (const name of failures) console.log(`  - ${name}`);
    process.exitCode = 1;
  } else {
    console.log('Home is the canonical public page and the Assistant wording is consistent.');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});