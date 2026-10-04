'use strict';
/**
 * Library Management test (`npm run verify:library-cms`).
 *
 * The rules under test:
 *
 *   1. /admin/library/ is backed by the managed Subjects + Documents model, never by
 *      the generated disk index.
 *   2. An administrator can upload, publish, hide, version and delete, and every one of
 *      those is real and persistent.
 *   3. Uploading a new version PRESERVES the previous file: two records, two byte sets,
 *      the old one still openable by staff.
 *   4. An archived version is invisible to students, server-side, not just in the UI.
 *   5. Group authorization is unchanged: a student still only receives their own group's
 *      published files, and cannot reach another group's bytes.
 *   6. Students and guests never receive a management control.
 *
 * Everything runs in a throwaway temporary store seeded by this file, so no real
 * document is created, replaced or deleted.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

process.env.DATA_STORE = 'file';
process.env.DATA_DIR = path.join(os.tmpdir(), `ga6-libcms-${crypto.randomBytes(6).toString('hex')}`);
process.env.NODE_ENV = 'development';
process.env.SESSION_SECRET = crypto.randomBytes(48).toString('base64url');
process.env.PORT = '0';

const puppeteer = require('puppeteer-core');
const { createApp } = require('../src/app');
const { store, init, close } = require('../src/db/store');
const { hashPassword } = require('../src/lib/password');
const documents = require('../src/services/documents');

const PASSWORD = 'Portal#Pass1';
const SHOTS = path.join(__dirname, '..', '..', 'tools', 'library-cms-smoke');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'latin1');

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

/** The CSRF token the server issued with this session. */
function csrfOf(jar) {
  return decodeURIComponent(/ga6_csrf_v2=([^;]+)/.exec(jar)?.[1] || '');
}

/** Cookie + CSRF, which is what any state-changing call needs. */
function writeHeaders(jar) {
  return { 'content-type': 'application/json', cookie: jar, 'x-csrf-token': csrfOf(jar) };
}

function jarToCookies(jar, baseUrl) {
  return jar.split('; ').map((pair) => {
    const index = pair.indexOf('=');
    return { name: pair.slice(0, index), value: pair.slice(index + 1), url: baseUrl };
  });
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
    try {
      localStorage.setItem('ecu.appearance', JSON.stringify({ theme: t, density: 'comfortable', motion: 'full' }));
      localStorage.setItem('ga6.language', l);
    } catch { /* private mode */ }
  }, theme, language);
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  return { page, errors };
}
async function seed() {
  await init();
  for (const name of ['Group A', 'Group B']) {
    if (!(await store.findGroupByName(name))) {
      await store.createGroup({ name, description: `Library CMS ${name}`, createdBy: 'smoke' });
    }
  }
  await store.importRoster([
    { email: 'a@ecu.edu.eg', name: 'Student A', studentId: '192600251', group: 'Group A', type: 'student',
      academicYear: '2026', advisorName: '', advisorEmail: '', source: 'library-cms' },
  ]);
  for (const account of [
    { name: 'CMS Admin', email: 'staff@ecu.edu.eg', role: 'superAdmin', group: '' },
    { name: 'Student A', email: 'a@ecu.edu.eg', role: 'user', group: 'Group A' },
  ]) {
    if (!(await store.findUserByEmail(account.email))) {
      await store.createUser({ ...account, passwordHash: await hashPassword(PASSWORD), confirmed: true, active: true });
    }
  }
  if (!(await store.listSubjects()).some((s) => s.slug === 'cms-math')) {
    await store.createSubject({ slug: 'cms-math', nameEn: 'CMS Mathematics', nameAr: 'رياضيات', code: 'MTH', description: 'CMS subject', active: true });
  }
  if (!(await store.listSubjects()).some((s) => s.slug === 'cms-phys')) {
    await store.createSubject({ slug: 'cms-phys', nameEn: 'CMS Physics', nameAr: 'فيزياء', code: 'PHY', description: 'CMS subject', active: true });
  }
}

/** Post a file the way the page does, so the test exercises the real request shape. */
async function upload(base, cookie, body) {
  return fetch(`${base}/api/admin/documents`, {
    method: 'POST',
    headers: writeHeaders(cookie),
    body: JSON.stringify({
      subject: 'cms-math',
      displayName: 'Lecture 01.pdf',
      weekNumber: '1',
      sessionKind: 'lecture',
      lectureNumber: '1',
      fileName: 'Lecture 01.pdf',
      fileBase64: PDF.toString('base64'),
      ...body,
    }),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
}
async function main() {
  if (!CHROME_CANDIDATES.length) {
    console.error('No Chrome or Edge executable found; the Library Management test cannot run.');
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
    const student = await signInJar(base, 'a@ecu.edu.eg');

    /* ============================================ A. upload, publish, archive */
    console.log('\n[A] An administrator uploads, publishes and archives');
    const first = await upload(base, admin, { groups: ['Group A'], published: true });
    check('first upload is accepted', first.status === 201, String(first.status));
    const v1Id = first.body?.document?.id;
    check('first upload is a new record, not a replacement', first.body?.versioned === false);
    check('first upload is published', first.body?.document?.published === true);
    check('the file really landed in storage', String(first.body?.document?.folderPath).includes('cms-math'),
      first.body?.document?.folderPath);

    const list1 = await fetch(`${base}/api/admin/documents`, { headers: { cookie: admin } }).then((r) => r.json());
    check('the admin list contains the new file',
      (list1.documents || []).some((d) => d.id === v1Id), `${(list1.documents || []).length} rows`);

    const bytes1 = await fetch(`${base}/api/documents/${encodeURIComponent(v1Id)}/file`, { headers: { cookie: admin } });
    const bytesText = await bytes1.text();
    check('the stored bytes are downloadable by staff', bytes1.status === 200 && bytesText.length > 0,
      `${bytes1.status}, ${bytesText.length} bytes`);

    /* ================================== B. a new version PRESERVES the previous */
    console.log('\n[B] Uploading a new version keeps the previous file');
    const second = await upload(base, admin, {
      groups: ['Group A'], published: true, keepPrevious: true, archivePrevious: true,
    });
    check('the replacement is accepted', second.status === 200 || second.status === 201, String(second.status));
    check('the upload is reported as a new version', second.body?.versioned === true,
      JSON.stringify(second.body?.versioned));
    const v2Id = second.body?.document?.id;
    check('the new version is its own record', Boolean(v2Id) && v2Id !== v1Id, `${v1Id} vs ${v2Id}`);
    check('the previous record is reported back', Boolean(second.body?.previous?.id));
    check('the previous version is archived', second.body?.previousArchived === true);
    check('the new version is the published one', second.body?.document?.published === true);
    /* clientView exposes folderPath, which is the storage key WITHOUT the file name, so
   the version suffix cannot be seen there. Ask the store for the real keys, and ask
   the filesystem whether both byte sets are really still there. */
    const rawV1 = await store.findDocumentById(v1Id);
    const rawV2 = await store.findDocumentById(v2Id);
    check('the two versions occupy different storage keys, so neither overwrote the other',
      Boolean(rawV1?.storageKey) && Boolean(rawV2?.storageKey) && rawV1.storageKey !== rawV2.storageKey,
      `${rawV1?.storageKey} vs ${rawV2?.storageKey}`);
    check('the new version took the next free slot instead of the occupied one',
      String(rawV2?.storageKey).includes('-v2'), rawV2?.storageKey);
    check('both byte sets are still on disk',
      await documents.documentFileExists(rawV1.storageKey) && await documents.documentFileExists(rawV2.storageKey));

    const afterList = await fetch(`${base}/api/admin/documents`, { headers: { cookie: admin } }).then((r) => r.json());
    const v1Row = (afterList.documents || []).find((d) => d.id === v1Id);
    const v2Row = (afterList.documents || []).find((d) => d.id === v2Id);
    check('both versions still exist as records', Boolean(v1Row) && Boolean(v2Row));
    check('the old version is stored as hidden', Boolean(v1Row) && v1Row.published === false);
    check('the new version is stored as published', Boolean(v2Row) && v2Row.published === true);
    check('the old version is still openable by an administrator',
      (await fetch(`${base}/api/documents/${encodeURIComponent(v1Id)}/file`, { headers: { cookie: admin } })).status === 200);
/* ============================ C. the hidden version is gone for students */
    console.log('\n[C] A hidden version is refused to students by the server');
    const stuList = await fetch(`${base}/api/documents/`, { headers: { cookie: student } }).then((r) => r.json());
    const stuIds = (stuList.documents || []).map((d) => d.id);
    check('the student sees the new published version', stuIds.includes(v2Id), JSON.stringify(stuIds));
    check('the student never receives the archived version', !stuIds.includes(v1Id));
    const stuOld = await fetch(`${base}/api/documents/${encodeURIComponent(v1Id)}/file`, { headers: { cookie: student } });
    check('the student cannot download the archived version even by id', stuOld.status === 404, String(stuOld.status));
    const stuNew = await fetch(`${base}/api/documents/${encodeURIComponent(v2Id)}/file`, { headers: { cookie: student } });
    check('the student can download their own published version', stuNew.status === 200, String(stuNew.status));

    /* ================================ D. group authorization is unchanged */
    console.log('\n[D] Group authorization still comes from the session, not the URL');
    const other = await upload(base, admin, {
      groups: ['Group B'], published: true, displayName: 'Group B Only.pdf', fileName: 'Group B Only.pdf',
    });
    const otherId = other.body?.document?.id;
    const stuOther = await fetch(`${base}/api/documents/?group=Group%20B`, { headers: { cookie: student } }).then((r) => r.json());
    check('a forged group parameter does not widen the student list',
      !(stuOther.documents || []).some((d) => d.id === otherId),
      JSON.stringify((stuOther.documents || []).map((d) => d.displayName)));
    const stuOtherFile = await fetch(`${base}/api/documents/${encodeURIComponent(otherId)}/file`, { headers: { cookie: student } });
    check('the student cannot open another group file by id', stuOtherFile.status === 404, String(stuOtherFile.status));
    const anon = await fetch(`${base}/api/documents/${encodeURIComponent(v2Id)}/file`);
    check('a guest cannot open a published file at all', anon.status === 401 || anon.status === 403, String(anon.status));
/* ================================= E. the admin page is the managed model */
    console.log('\n[E] /admin/library/ is the managed model, not the disk index');
    {
      const { page, errors } = await makePage(browser);
      await page.setCookie(...jarToCookies(admin, base));
      await page.goto(`${base}/admin/library/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#adminLibrary .library__file');
      const s = await page.evaluate(() => {
        const shown = (sel, root = document) => { const el = root.querySelector(sel); return Boolean(el) && el.offsetParent !== null; };
        return {
          heading: document.querySelector('h1')?.textContent.trim(),
          subjects: document.querySelectorAll('#adminLibrary .library__subject').length,
          files: document.querySelectorAll('#adminLibrary .library__file').length,
          uploadForm: shown('#libraryUploadForm'),
          deleteControls: document.querySelectorAll('#adminLibrary .btn--danger').length,
          publishControls: document.querySelectorAll('#adminLibrary [data-publish]').length,
          replaceControls: document.querySelectorAll('#adminLibrary [data-replace]').length,
          /* the old page pulled every row from the generated disk index */
          diskIndexRows: document.querySelectorAll('#adminLibrary [href*="path="]').length,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      check('the page is titled Library Management', /Library Management/.test(s.heading || ''), s.heading);
      check('subjects are rendered as Library tiles', s.subjects > 0, `${s.subjects}`);
      const all = await fetch(`${base}/api/admin/documents`, { headers: { cookie: admin } }).then((r) => r.json());
      check('every stored document is listed, published and archived alike',
        s.files === (all.documents || []).length,
        `${s.files} shown / ${(all.documents || []).length} stored`);
      check('an archived version is still listed for the administrator',
        (all.documents || []).some((d) => d.published === false),
        JSON.stringify((all.documents || []).map((d) => `${d.displayName}:${d.published}`)));
      check('the upload form is on the page', s.uploadForm);
      check('an administrator gets delete controls', s.deleteControls > 0, `${s.deleteControls}`);
      check('an administrator gets publish/hide controls', s.publishControls > 0, `${s.publishControls}`);
      check('an administrator gets a new-version control', s.replaceControls > 0, `${s.replaceControls}`);
      check('nothing is drawn from the disk index any more', s.diskIndexRows === 0, `${s.diskIndexRows}`);
      check('no horizontal overflow', s.overflow <= 0, `${s.overflow}px`);
      check('no console error on Library Management', errors.length === 0, errors[0] || '');
      await page.screenshot({ path: path.join(SHOTS, 'library-management.png') });
      await page.close();
    }
/* ================== F. staging a replacement never uploads by itself */
    console.log('\n[F] "New version" only stages the form; it uploads nothing');
    {
      const { page, errors } = await makePage(browser);
      await page.setCookie(...jarToCookies(admin, base));
      await page.goto(`${base}/admin/library/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#adminLibrary .library__file');
      const beforeCount = await page.evaluate(() => document.querySelectorAll('#adminLibrary .library__file').length);
      page.on('dialog', async (d) => { await d.accept(); });
      await page.click(`#adminLibrary [data-replace="${v2Id}"]`);
      await page.waitForSelector('#libraryReplaceBanner:not([hidden])', { timeout: 8000 });
      const staged = await page.evaluate(() => ({
        banner: Boolean(document.querySelector('#libraryReplaceBanner .notice')),
        keep: document.getElementById('libraryUploadKeepPrevious')?.checked,
        files: document.querySelectorAll('#adminLibrary .library__file').length,
      }));
      check('the replace banner explains the previous file is kept', staged.banner);
      check('"keep the previous version" is ticked', staged.keep === true);
      check('nothing was uploaded by staging a replacement', staged.files === beforeCount,
        `${beforeCount} -> ${staged.files}`);
      await page.screenshot({ path: path.join(SHOTS, 'library-replace-staged.png') });
      check('no console error while staging', errors.length === 0, errors[0] || '');
      await page.close();
    }

    /* ==================================== G. delete is confirmed and real */
    console.log('\n[G] Deletion is confirmed, and it is a real deletion');
    {
      const { page, errors } = await makePage(browser);
      await page.setCookie(...jarToCookies(admin, base));
      await page.goto(`${base}/admin/library/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#adminLibrary .library__file');
      let confirmed = false;
      page.on('dialog', async (d) => { confirmed = true; await d.accept(); });
      await page.click(`#adminLibrary [data-delete-document="${otherId}"]`);
      await page.waitForFunction(
        (id) => !document.querySelector(`[data-document="${id}"]`),
        { timeout: 15000 },
        otherId,
      ).catch(() => {});
      check('deleting asks for confirmation first', confirmed);
      const gone = await fetch(`${base}/api/admin/documents`, { headers: { cookie: admin } }).then((r) => r.json());
      check('the document is really gone from the store',
        !(gone.documents || []).some((d) => d.id === otherId));
      check('the page dropped the deleted row from the list',
        !(await page.evaluate((id) => Boolean(document.querySelector(`[data-document="${id}"]`)), otherId)));
      /* Subject deletion must still refuse while it holds documents. The route is keyed
         by subject ID, not by slug, so look the id up rather than guessing. */
      const subjectsNow = await fetch(`${base}/api/admin/subjects`, { headers: { cookie: admin } }).then((r) => r.json());
      const mathId = (subjectsNow.subjects || []).find((s) => s.slug === 'cms-math')?.id;
      const blocked = await fetch(`${base}/api/admin/subjects/${encodeURIComponent(mathId)}`,
        { method: 'DELETE', headers: writeHeaders(admin) });
      check('a subject that still holds documents is not deleted', blocked.status === 409, String(blocked.status));
      const stillThere = await fetch(`${base}/api/admin/subjects`, { headers: { cookie: admin } }).then((r) => r.json());
      check('the refused subject was left untouched',
        (stillThere.subjects || []).some((s) => s.slug === 'cms-math'));
      check('no console error while deleting', errors.length === 0, errors[0] || '');
      await page.close();
    }
/* ============= H. students and guests get no management surface at all */
    console.log('\n[H] Students and guests never see a management control');
    {
      const asStudent = await fetch(`${base}/api/admin/documents`, { headers: { cookie: student } });
      check('a student cannot read the management list', asStudent.status === 401 || asStudent.status === 403,
        String(asStudent.status));
      const studentWrite = await fetch(`${base}/api/admin/documents`, {
        method: 'POST',
        headers: writeHeaders(student),
        body: JSON.stringify({ subject: 'cms-math', groups: ['Group A'], fileName: 'x.pdf', fileBase64: PDF.toString('base64') }),
      });
      check('a student cannot upload', studentWrite.status === 401 || studentWrite.status === 403,
        String(studentWrite.status));
      const studentDelete = await fetch(`${base}/api/admin/documents/${encodeURIComponent(v2Id)}`,
        { method: 'DELETE', headers: writeHeaders(student) });
      check('a student cannot delete', studentDelete.status === 401 || studentDelete.status === 403,
        String(studentDelete.status));
      const guest = await fetch(`${base}/api/admin/documents`, { method: 'DELETE', headers: writeHeaders('') });
      check('a guest cannot reach the management API at all',
        [401, 403, 404].includes(guest.status), String(guest.status));
    }
    {
      const { page } = await makePage(browser);
      await page.setCookie(...jarToCookies(student, base));
      await page.goto(`${base}/user/documents/`, { waitUntil: 'networkidle2' });
      await new Promise((r) => setTimeout(r, 1200));
      const s = await page.evaluate(() => ({
        danger: document.querySelectorAll('.btn--danger').length,
        publish: document.querySelectorAll('[data-publish], [data-delete-document], [data-replace]').length,
        upload: Boolean(document.querySelector('#uploadForm, #libraryUploadForm')),
      }));
      check('the student library page shows no delete control', s.danger === 0, `${s.danger}`);
      check('the student library page shows no management control', s.publish === 0, `${s.publish}`);
      check('the student library page shows no upload form', !s.upload);
      await page.close();
    }

    /* ================= I. responsive, both languages, every theme */
    console.log('\n[I] The Library Management page holds up in both languages and themes');
    for (const language of ['en', 'ar']) {
      for (const width of WIDTHS) {
        const { page, errors } = await makePage(browser, { width, height: 900 }, { language });
        await page.setCookie(...jarToCookies(admin, base));
        await page.goto(`${base}/admin/library/`, { waitUntil: 'networkidle2' });
        await page.waitForSelector('#adminLibrary .library__file');
        const geo = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          files: document.querySelectorAll('#adminLibrary .library__file').length,
          dir: document.documentElement.getAttribute('dir'),
        }));
        check(`content present @${width}px ${language}`, geo.files > 0, `${geo.files} files`);
        check(`no horizontal overflow @${width}px ${language}`, geo.overflow <= 0, `${geo.overflow}px`);
        check(`no console error @${width}px ${language}`, errors.length === 0, errors[0] || '');
        if (width === 390) await page.screenshot({ path: path.join(SHOTS, `library-${language}-${width}.png`) });
        await page.close();
      }
    }
    for (const theme of ['light', 'dark', 'system']) {
      const { page, errors } = await makePage(browser, { width: 1440, height: 900 }, { theme });
      await page.setCookie(...jarToCookies(admin, base));
      await page.goto(`${base}/admin/library/`, { waitUntil: 'networkidle2' });
      await page.waitForSelector('#adminLibrary .library__folder');
      const painted = await page.evaluate(() => getComputedStyle(document.querySelector('.library__folder')).color);
      check(`the Library page is painted in ${theme}`, Boolean(painted) && painted !== 'rgba(0, 0, 0, 0)', painted);
      check(`no console error in ${theme}`, errors.length === 0, errors[0] || '');
      await page.close();
    }
} finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await close();
  }

  console.log(`\n${passed} Library Management checks passed, ${failures.length} failed.`);
  if (failures.length) {
    console.log('Failed:');
    for (const name of failures) console.log(`  - ${name}`);
    process.exitCode = 1;
  } else {
    console.log('The Library is admin-managed: real uploads, preserved versions, server-side visibility.');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
