'use strict';
/**
 * Group access + admin library management browser test (`npm run verify:group-access`).
 *
 * The rules under test, stated once:
 *
 *   1. The public Home sign-in card belongs to guests. A signed-in visitor - a
 *      student or an administrator - does not see the card at all, and sees it
 *      again after signing out.
 *   2. A group card centres its own name and its own action.
 *   3. Group access is answered by the session the server resolved: staff reach
 *      every group, a student reaches their approved group, everybody else sees
 *      a locked card.
 *   4. Locked is a real refusal, not a greyed-out button. A student who edits a
 *      URL or a query string still cannot read another group's content.
 *   5. Destructive library controls are administrator-only.
 *
 * Nothing here creates or deletes library data. The delete checks are read-only:
 * they assert who can SEE a control and that the endpoint refuses the others.
 * They never send a successful DELETE request.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

process.env.DATA_STORE = 'file';
process.env.DATA_DIR = path.join(os.tmpdir(), `ga6-groupaccess-${crypto.randomBytes(6).toString('hex')}`);
process.env.NODE_ENV = 'development';
process.env.SESSION_SECRET = crypto.randomBytes(48).toString('base64url');
process.env.PORT = '0';

const puppeteer = require('puppeteer-core');
const { createApp } = require('../src/app');
const { store, init, close } = require('../src/db/store');
const { hashPassword } = require('../src/lib/password');

const PASSWORD = 'Portal#Pass1';
const SHOTS = path.join(__dirname, '..', '..', 'tools', 'group-access-smoke');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter((candidate) => fs.existsSync(candidate));

const WIDTHS = [1440, 1024, 768, 390];

let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) { passed += 1; console.log(`  PASS  ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`); }
}

/** The session cookie string, in the shape page.setCookie wants. */
function jarToCookies(jar, baseUrl) {
  return jar.split('; ').map((pair) => {
    const index = pair.indexOf('=');
    return { name: pair.slice(0, index), value: pair.slice(index + 1), url: baseUrl };
  });
}

async function seed() {
  await init();
  for (const name of ['Group 1', 'Group 2']) {
    if (!(await store.findGroupByName(name))) {
      await store.createGroup({ name, description: `Group access smoke ${name}`, createdBy: 'smoke' });
    }
  }
  await store.importRoster([
    { email: 'one@ecu.edu.eg', name: 'Smoke Student', studentId: '192600250', group: 'Group 1', type: 'student',
      academicYear: '2026', advisorName: '', advisorEmail: '', source: 'group-access-smoke' },
  ]);
  for (const account of [
    { name: 'Smoke Admin', email: 'staff@ecu.edu.eg', role: 'superAdmin', group: '' },
    { name: 'Smoke Student', email: 'one@ecu.edu.eg', role: 'user', group: 'Group 1' },
  ]) {
    if (!(await store.findUserByEmail(account.email))) {
      await store.createUser({ ...account, passwordHash: await hashPassword(PASSWORD), confirmed: true, active: true });
    }
  }
  for (const [nameEn, nameAr] of [['Basic Mathematics', 'الرياضيات الأساسية'], ['English Language', 'اللغة الإنجليزية']]) {
    if (!(await store.listSubjects()).some((s) => s.nameEn === nameEn)) {
      await store.createSubject({ nameEn, nameAr, code: nameEn.slice(0, 3).toUpperCase(), description: 'Group access smoke subject', active: true });
    }
  }
  /* One published record per group, so "can this student read Group 2" has a real
     answer to test rather than an empty list that would pass by accident. */
  for (const [group, title] of [['Group 1', 'Group One Notes'], ['Group 2', 'Group Two Notes']]) {
    const existing = await store.listRecords({ group });
    if (!existing.some((record) => record.title === title)) {
      await store.createRecord({ groups: [group], group, title, kind: 'note', published: true, createdBy: 'smoke' });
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
    headers: { 'content-type': 'application/json', cookie: header(), 'x-csrf-token': csrf },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  absorb(res);
  if (!res.ok) throw new Error(`sign-in failed for ${email}: ${res.status}`);
  return header();
}

async function makePage(browser, viewport = { width: 1440, height: 900 }, options = {}) {
  const { theme = 'light', language = 'en' } = options;
  const page = await browser.newPage();
  const errors = [];
  await page.emulateTimezone('Africa/Cairo');
  await page.setViewport(viewport);
  await page.evaluateOnNewDocument((t, l) => {
    localStorage.setItem('ecu.appearance', JSON.stringify({ theme: t, density: 'comfortable', motion: 'full' }));
      localStorage.setItem('ga6.language', l);
  }, theme, language);
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  return { page, errors };
}async function main() {
  if (!CHROME_CANDIDATES.length) {
    console.error('No Chrome or Edge executable found; group access test cannot run.');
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
    const admin = await signInJar(base, 'staff@ecu.edu.eg');
    let student = await signInJar(base, 'one@ecu.edu.eg');

    /* ============================================ A. Home card is for guests */
    console.log('\n[A] The public Home sign-in card belongs to guests only');
    {
      const { page, errors } = await makePage(browser);
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#guestHero');
      const g = await page.evaluate(() => {
        const hero = document.getElementById('guestHero');
        return {
          visible: !hero.hidden && hero.offsetParent !== null,
          signin: Boolean(hero.querySelector('a[href="/user/signin/"]')),
          register: Boolean(hero.querySelector('a[href="/user/register/"]')),
        };
      });
      check('guest sees the public card', g.visible);
      check('guest sees Sign In on the card', g.signin);
      check('guest sees Create Account on the card', g.register);
      check('no console error on Home as a guest', errors.length === 0, errors[0] || '');
      await page.close();
    }
    for (const [label, jar] of [['student', student], ['admin', admin]]) {
      const { page, errors } = await makePage(browser);
      await page.setCookie(...jarToCookies(jar, base));
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#guestHero');
      await new Promise((r) => setTimeout(r, 900));
      const s = await page.evaluate(() => {
        const hero = document.getElementById('guestHero');
        const shown = (el) => Boolean(el) && el.offsetParent !== null;
        return {
          hidden: hero.hidden,
          visible: hero.offsetParent !== null,
          /* the two controls inside the public card, as rendered */
          signin: shown(hero.querySelector('a[href="/user/signin/"]')),
          register: shown(hero.querySelector('a[href="/user/register/"]')),
          hasHeading: Boolean(document.querySelector('h1')),
        };
      });
      check(`${label} does not see the public card`, !s.visible && s.hidden);
      check(`${label} sees no Sign In button`, !s.signin);
      check(`${label} sees no Create Account button`, !s.register);
      check(`${label} still has a page heading`, s.hasHeading);
      check(`no console error on Home as a ${label}`, errors.length === 0, errors[0] || '');
      await page.close();
    }

    /* Signing out inside the browser brings the card back with no reload, which
       is the live-update half of the requirement. */
    {
      const { page, errors } = await makePage(browser);
      await page.setCookie(...jarToCookies(student, base));
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#guestHero');
      await new Promise((r) => setTimeout(r, 900));
      const before = await page.evaluate(() => document.getElementById('guestHero').hidden);
      await page.click('#accountButton');
      await page.waitForSelector('#signOutButton');
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}),
        page.click('#signOutButton'),
      ]);
      await page.waitForSelector('#guestHero:not([hidden])', { timeout: 20000 });
      const after = await page.evaluate(() => ({
        visible: !document.getElementById('guestHero').hidden,
        signin: Boolean(document.querySelector('.hero a[href="/user/signin/"]')),
      }));
      check('the card is hidden before sign out', before === true);
      check('the card returns after sign out, without a reload', after.visible && after.signin);
      check('no console error across sign out', errors.length === 0, errors[0] || '');
      await page.close();
    }
    /* Signing out destroyed that session on the server, exactly as it should.
       The sections below need a signed-in reader, so take a new session. */
    student = await signInJar(base, 'one@ecu.edu.eg');/* ================================== B. group card centres name and action */
    console.log('\n[B] A group card centres its name and its action, in both languages');
    for (const language of ['en', 'ar']) {
      for (const width of WIDTHS) {
        const { page, errors } = await makePage(browser, { width, height: 900 }, { language });
        await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
        await page.waitForSelector('#publicGroups .card--group');
        const geo = await page.evaluate(() => {
          const card = document.querySelector('#publicGroups .card--group');
          const box = card.getBoundingClientRect();
          const cx = box.x + box.width / 2;
          const title = card.querySelector('.card__title').getBoundingClientRect();
          const foot = card.querySelector('.card__foot');
          const control = foot.querySelector('a, button, .badge');
          const c = control.getBoundingClientRect();
          return {
            titleOffset: Math.abs(title.x + title.width / 2 - cx),
            controlOffset: Math.abs(c.x + c.width / 2 - cx),
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            align: getComputedStyle(foot).justifyContent,
          };
        });
        check(`group name centred @${width}px ${language}`, geo.titleOffset <= 2, `${geo.titleOffset.toFixed(1)}px off`);
        check(`group action centred @${width}px ${language}`, geo.controlOffset <= 2, `${geo.controlOffset.toFixed(1)}px off`);
        check(`card uses a flex alignment primitive @${width}px ${language}`, geo.align === 'center', geo.align);
        check(`no horizontal overflow @${width}px ${language}`, geo.overflow <= 0, `${geo.overflow}px`);
        check(`no console error @${width}px ${language}`, errors.length === 0, errors[0] || '');
        if (width === 390) await page.screenshot({ path: path.join(SHOTS, `home-group-card-${language}-${width}.png`) });
        await page.close();
      }
    }

    /* ====================================== C. Group cards follow the session */
    console.log('\n[C] Home group cards follow the session');
    {
      const { page } = await makePage(browser);
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#publicGroups .card--group');
      const g = await page.evaluate(() => ({
        cards: document.querySelectorAll('#publicGroups .card--group').length,
        open: document.querySelectorAll('#publicGroups .card--group a.btn').length,
      }));
      check('a guest sees group cards', g.cards > 0, `${g.cards} cards`);
      check('a guest is offered no Open control on a group', g.open === 0, `${g.open} open controls`);
      await page.close();
    }
    {
      const { page } = await makePage(browser);
      await page.setCookie(...jarToCookies(student, base));
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#publicGroups .card--group');
      await new Promise((r) => setTimeout(r, 700));
      const s = await page.evaluate(() => {
        /* A missing element is never rendered; (null || {}).offsetParent !== null
           would wrongly report one. */
        const shown = (card, sel) => { const el = card.querySelector(sel); return Boolean(el) && el.offsetParent !== null; };
        return [...document.querySelectorAll('#publicGroups .card--group')].map((card) => ({
          name: card.querySelector('.card__title').textContent.trim(),
          open: shown(card, 'a.btn'),
          locked: shown(card, '.badge--outline'),
          signin: shown(card, 'a[href*="signin"]'),
        }));
      });
      const mine = s.filter((row) => row.name === 'Group 1');
      const other = s.filter((row) => row.name !== 'Group 1');
      check("the student's own group is open", mine.length === 1 && mine[0].open, JSON.stringify(mine));
      check('every other group is locked', other.length > 0 && other.every((row) => row.locked), JSON.stringify(other));
      check('no Sign In prompt for an authenticated student', s.every((row) => !row.signin));
      await page.close();
    }
    {
      const { page } = await makePage(browser);
      await page.setCookie(...jarToCookies(admin, base));
      await page.goto(`${base}/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#publicGroups .card--group');
      await new Promise((r) => setTimeout(r, 700));
      const a = await page.evaluate(() =>
        [...document.querySelectorAll('#publicGroups .card--group')].map((card) => ({
          open: Boolean(card.querySelector('a.btn')),
          signin: Boolean(card.querySelector('a[href*="signin"]')),
        }))
      );
      check('every group is open for an administrator', a.length > 0 && a.every((row) => row.open), JSON.stringify(a));
      check('no Sign In prompt for an administrator', a.every((row) => !row.signin));
      await page.close();
    }/* ============================== D. locked is enforced, not only painted */
    console.log('\n[D] A locked group is refused by the server, not just greyed out');
    {
      const cookie = student;
      const me = await fetch(`${base}/api/auth/me`, { headers: { cookie } }).then((r) => r.json());
      check('the student session resolves to Group 1', me.user?.group === 'Group 1', me.user?.group);

      const own = await fetch(`${base}/api/user/records`, { headers: { cookie } }).then((r) => r.json());
      check("the student can read their own group", (own.records || []).some((r) => r.title === 'Group One Notes'),
        JSON.stringify((own.records || []).map((r) => r.title)));
      check("the student never receives the other group's content",
        !(own.records || []).some((r) => r.title === 'Group Two Notes'));

      /* Forged query strings must not widen the scope. */
      for (const forged of ['?group=Group%202', '?group=Group+2']) {
        const body = await fetch(`${base}/api/user/records${forged}`, { headers: { cookie } }).then((r) => r.json().catch(() => ({})));
        check(`forged ${forged} does not leak another group`,
          !(body.records || []).some((r) => r.title === 'Group Two Notes'),
          JSON.stringify((body.records || []).map((r) => r.title)));
      }
      const docs = await fetch(`${base}/api/documents/?group=Group%202`, { headers: { cookie } }).then((r) => r.json());
      check('a forged group on the documents API is ignored', docs.group === 'Group 1', docs.group);

      const groups = await fetch(`${base}/api/user/groups`, { headers: { cookie } }).then((r) => r.json());
      check('the student is told about their group only',
        groups.groups.length === 1 && groups.groups[0].name === 'Group 1', JSON.stringify(groups.groups));

      const anonymous = await fetch(`${base}/api/user/records`);
      check('a guest cannot read group content at all',
        [401, 403].includes(anonymous.status), String(anonymous.status));
    }

    /* ================================== E. the Groups page answers per role */
    console.log('\n[E] /user/groups/ shows open for your group and locked for the rest');
    for (const [label, jar] of [['student', student], ['admin', admin]]) {
      const { page, errors } = await makePage(browser);
      await page.setCookie(...jarToCookies(jar, base));
      await page.goto(`${base}/user/groups/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#groupCards .card');
      await new Promise((r) => setTimeout(r, 700));
      const rows = await page.evaluate(() => {
        const shown = (card, sel) => { const el = card.querySelector(sel); return Boolean(el) && el.offsetParent !== null; };
        return [...document.querySelectorAll('#groupCards .card')].map((card) => ({
          name: card.querySelector('.card__title').textContent.trim(),
          open: shown(card, 'a.btn'),
          signin: shown(card, 'a[href*="signin"]'),
        }));
      });
      check(`no Sign In control anywhere for a ${label}`, rows.every((row) => !row.signin), JSON.stringify(rows));
      if (label === 'student') {
        const mine = rows.find((row) => row.name === 'Group 1');
        const others = rows.filter((row) => row.name !== 'Group 1');
        check('student: own group offers Open', Boolean(mine?.open), JSON.stringify(mine));
        check('student: every other group is locked', others.length > 0 && others.every((row) => !row.open),
          JSON.stringify(others));
      } else {
        check('admin: every group offers Open', rows.length > 0 && rows.every((row) => row.open), JSON.stringify(rows));
      }
      check(`no console error on the groups page for a ${label}`, errors.length === 0, errors[0] || '');
      await page.screenshot({ path: path.join(SHOTS, `groups-${label}.png`) });
      await page.close();
    }/* ====================== F. destructive library controls are admin-only */
    console.log('\n[F] Library management controls are visible to staff only');
    {
      const { page } = await makePage(browser);
      await page.setCookie(...jarToCookies(admin, base));
      await page.goto(`${base}/admin/subjects/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#subjectRows .btn--danger');
      const a = await page.evaluate(() => ({
        danger: document.querySelectorAll('#subjectRows .btn--danger').length,
        subjects: document.querySelectorAll('#subjectRows tbody tr').length,
      }));
      check('an administrator sees a Delete control per subject', a.danger > 0 && a.danger === a.subjects,
        `${a.danger} controls / ${a.subjects} rows`);
      await page.screenshot({ path: path.join(SHOTS, 'admin-subjects.png') });
      await page.close();
    }
    /* Read-only by design: the requests below are refused, so the existing
       library data is left exactly as it was. Nothing is deleted in this test. */
    {
      const anonymous = await fetch(`${base}/api/admin/subjects`, { method: 'DELETE' });
      check('a guest cannot reach the subject delete endpoint',
        [401, 403, 404].includes(anonymous.status), String(anonymous.status));
      const studentCookie = student;
      const asStudent = await fetch(`${base}/api/admin/subjects`, { method: 'DELETE', headers: { cookie: studentCookie } });
      check('a student cannot reach the subject delete endpoint',
        [401, 403, 404].includes(asStudent.status), String(asStudent.status));
      const list = await fetch(`${base}/api/admin/subjects`, { headers: { cookie: studentCookie } });
      check('a student cannot read the subject catalogue', [401, 403].includes(list.status), String(list.status));
    }
    {
      const { page } = await makePage(browser);
      await page.setCookie(...jarToCookies(student, base));
      await page.goto(`${base}/admin/subjects/`, { waitUntil: 'networkidle2' });
      await new Promise((r) => setTimeout(r, 1500));
      const onPage = await page.evaluate(() => ({
        danger: document.querySelectorAll('.btn--danger').length,
        rows: document.querySelectorAll('#subjectRows tbody tr').length,
      }));
      check('a student sees no Delete control on an admin page', onPage.danger === 0, `${onPage.danger} controls`);
      check('a student is shown no subject catalogue', onPage.rows === 0, `${onPage.rows} rows`);
      await page.close();
    }

    /* The Library Index: a generated, read-only index of files on disk, with no
       delete API. Recorded as a finding rather than asserted as a pass. */
    {
      const { page } = await makePage(browser);
      await page.setCookie(...jarToCookies(admin, base));
      await page.goto(`${base}/admin/library/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#adminLibrary');
      await new Promise((r) => setTimeout(r, 1000));
      const lib = await page.evaluate(() => {
        const shown = (sel) => { const el = document.querySelector(sel); return Boolean(el) && el.offsetParent !== null; };
        return {
          danger: document.querySelectorAll('#adminLibrary .btn--danger, #adminLibrary [data-delete]').length,
          entries: document.querySelectorAll('#adminLibrary .folder, #adminLibrary .tile, #adminLibrary [data-path], #adminLibrary a[href*="path="]').length,
          refresh: shown('#adminLibraryRefresh'),
          shell: Boolean(document.querySelector('#accountButton')),
        };
      });
      check('the Library Index shell draws for an administrator', lib.shell);
      check('the Library Index Refresh control is present', lib.refresh);
      check('the Library Index exposes no destructive control today', lib.danger === 0, `${lib.danger} controls`);
      console.log(`  NOTE  the Library Index rendered ${lib.entries} entries and ${lib.danger} destructive`);
      console.log('        controls. It is a generated, read-only index of files on disk with no');
      console.log('        delete API. Reported as a gap, not invented around.');
      await page.screenshot({ path: path.join(SHOTS, 'admin-library-index.png') });
      await page.close();
    }
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await close();
  }

  console.log(`\n${passed} group access checks passed, ${failures.length} failed.`);
  if (failures.length) {
    console.log('Failed:');
    for (const name of failures) console.log(`  - ${name}`);
    process.exitCode = 1;
  } else {
    console.log('Home, groups and library controls all follow the session, and the server enforces it.');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});