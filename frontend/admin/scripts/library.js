/**
 * /admin/library/ - Library Management.
 *
 * This page used to render `mountLibraryExplorer`, which read
 * GET /api/public/material-library: a generated, read-only index built by scanning a
 * folder on the server disk (backend/scripts/import-material-library.js ->
 * data_base/material-library.json). That index has no write path at all, so nothing on
 * it could ever be created, published, replaced or deleted.
 *
 * It now reads the same records the rest of the admin area already manages -
 * GET /api/admin/documents and GET /api/admin/subjects - and keeps the original
 * Library look: the same `.library__grid` / `.library__folder` subject tiles and
 * `.library__files` / `.library__file` rows, the same badges, spacing and icons. Only
 * the management controls are new.
 *
 * Nothing here decides who may read anything. The server does that in
 * services/documents.js `canReadDocument`, which requires published + group membership
 * and ignores any group the client asks for. This page simply reflects it.
 */
import { bootAdmin } from '/shared/admin-layout.js';
import { api, invalidateApi } from '/shared/api.js';
import {
  escapeHtml,
  svg,
  formatBytes,
  formatDate,
  showMessage,
  setBusy,
  toast,
  confirmDialog,
} from '/shared/ui.js';
import { t, serverText, language } from '/shared/i18n.js';
import { permissions } from '/shared/session.js';
import { createView } from '/shared/ui/view.js';
import { documentViewerHref, fileKind } from '/shared/data/library.js';

const session = await bootAdmin({ active: 'library' });
if (!session) throw new Error('redirecting');

/* The same two capabilities the documents page uses. A role that may view but not
   manage gets the library without any destructive control - the server enforces the
   same split, this only keeps the interface honest. */
const canManage = permissions().capabilities?.includes('documentsManage');

const host = document.getElementById('adminLibrary');
const counter = document.getElementById('adminLibraryCount');
const searchInput = document.getElementById('adminLibrarySearch');
const banner = document.getElementById('libraryReplaceBanner');

const groupSelect = document.getElementById('libraryUploadGroups');
const subjectSelect = document.getElementById('libraryUploadSubject');
const weekInput = document.getElementById('libraryUploadWeek');
const kindSelect = document.getElementById('libraryUploadKind');
const lectureInput = document.getElementById('libraryUploadLecture');
const titleInput = document.getElementById('libraryUploadTitle');
const keepPreviousInput = document.getElementById('libraryUploadKeepPrevious');
const publishedInput = document.querySelector('#libraryUploadForm [name="published"]');
const fileInput = document.getElementById('libraryUploadFile');
const fileList = document.getElementById('libraryUploadFileList');
const dropzone = document.getElementById('libraryUploadDropzone');
const form = document.getElementById('libraryUploadForm');
const submitButton = document.getElementById('libraryUploadUploadSubmit')
  || document.getElementById('libraryUploadSubmit');

const subjectLabel = (subject) =>
  (language() === 'en' ? subject.nameEn || subject.nameAr : subject.nameAr || subject.nameEn)
  || subject.slug;

/** base64 in chunks: a large video blows the call stack if converted in one go. */
function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(t('msg.readFailed')));
    reader.onload = () => {
      const result = String(reader.result || '');
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}
/* ------------------------------------------------------------- rendering */

/** One file row, in the original Library design, plus the management controls. */
function fileRow(doc) {
  const kind = fileKind(String(doc.mimeType || '').split('/').pop());
  const badge = doc.published
    ? `<span class="badge badge--success">${svg('check')}${escapeHtml(t('documents.published'))}</span>`
    : `<span class="badge badge--outline">${escapeHtml(t('state.hidden'))}</span>`;

  const controls = canManage
    ? `
      <button class="btn btn--ghost btn--sm" type="button" data-publish="${escapeHtml(doc.id)}"
              data-next="${doc.published ? 'false' : 'true'}"
              data-name="${escapeHtml(doc.displayName)}">
        ${svg(doc.published ? 'eye-off' : 'eye')}
        <span>${escapeHtml(doc.published ? t('action.unpublish') : t('action.publish'))}</span></button>
      <button class="btn btn--secondary btn--sm" type="button" data-replace="${escapeHtml(doc.id)}">
        ${svg('refresh-cw')}
        <span>${escapeHtml(t('action.newVersion'))}</span></button>
      <button class="btn btn--danger btn--sm" type="button" data-delete-document="${escapeHtml(doc.id)}"
              data-name="${escapeHtml(doc.displayName)}">
        ${escapeHtml(t('action.delete'))}</button>`
    : '';

  return `<li class="library__file" data-document="${escapeHtml(doc.id)}">
      <span class="library__file-icon library__file-icon--${kind.kind}">${svg(kind.icon)}</span>
      <span class="library__file-body">
        <span class="library__file-name" dir="auto">${escapeHtml(doc.displayName)}</span>
        <span class="library__file-meta">
          ${badge}
          <span dir="ltr">${escapeHtml(formatBytes(doc.size))}</span>
          <span dir="ltr">${escapeHtml(doc.folderPath || '')}</span>
          ${doc.createdAt ? `<span>${escapeHtml(formatDate(doc.createdAt))}</span>` : ''}
        </span>
      </span>
      <span class="library__file-actions">
        <a class="btn btn--secondary btn--sm" href="${documentViewerHref(doc.id)}">${svg('eye')}
          <span>${escapeHtml(t('action.openInViewer'))}</span></a>
        ${controls}
      </span>
    </li>`;
}

/** One subject tile, with its files underneath - the Library shape, plus a delete. */
function subjectCard(subject, docs) {
  const published = docs.filter((doc) => doc.published).length;
  const meta = t('admin.librarySubjectMeta', { files: docs.length, published });
  const remove = canManage
    ? `<span class="library__folder-actions">
         <button class="btn btn--danger btn--sm" type="button" data-delete-subject="${escapeHtml(subject.slug)}"
                 data-name="${escapeHtml(subject.nameEn)}">${escapeHtml(t('action.delete'))}</button>
       </span>`
    : '';

  return `<section class="library__subject">
      <div class="library__folder library__folder--static">
        <span class="library__folder-icon">${svg('book-open')}</span>
        <span class="library__folder-body">
          <span class="library__folder-name">${escapeHtml(subject.nameEn)}</span>
          <span class="library__folder-meta">${escapeHtml(meta)}</span>
        </span>
        ${remove}
      </div>
      ${docs.length
        ? `<ul class="library__files">${docs.map(fileRow).join('')}</ul>`
        : `<p class="muted small" style="padding:0 var(--space-4)">${escapeHtml(t('admin.noDocumentsBody'))}</p>`}
    </section>`;
}
/* ----------------------------------------------------------------- the view */

let allSubjects = [];
let allGroups = [];

const view = createView('#adminLibrary', {
  load: async () => {
    const [data, groups] = await Promise.all([
      api.get('/api/admin/documents'),
      api.get('/api/admin/groups'),
    ]);
    allSubjects = data.subjects || [];
    allGroups = groups.groups || [];
    fillPickers();
    return data;
  },
  isEmpty: (data) => !(data?.documents || []).length,
  empty: { icon: 'folder-open', titleKey: 'admin.noDocumentsBody', bodyKey: 'admin.librarySourceNote' },
  render: (data) => {
    const docs = data.documents || [];
    const query = String(searchInput?.value || '').trim().toLowerCase();
    const shown = query
      ? docs.filter((doc) => `${doc.displayName} ${doc.subjectName} ${(doc.groups || []).join(' ')}`
        .toLowerCase().includes(query))
      : docs;
    if (counter) counter.textContent = String(shown.length);

    if (!shown.length) {
      return `<div class="state" role="status">
          <span class="state__icon">${svg(query ? 'search' : 'folder-open')}</span>
          <p class="state__title">${escapeHtml(query ? t('msg.searchNoResults') : t('admin.noDocumentsBody'))}</p>
          <p class="state__body">${escapeHtml(query ? t('msg.searchNoResultsBody') : t('admin.librarySourceNote'))}</p>
        </div>`;
    }

    /* Group by subject, keeping the subject order the server sent. */
    const bySubject = new Map(allSubjects.map((subject) => [subject.slug, []]));
    for (const doc of shown) {
      if (!bySubject.has(doc.subject)) bySubject.set(doc.subject, []);
      bySubject.get(doc.subject).push(doc);
    }
    const cards = [...bySubject.entries()]
      .filter(([, docs]) => docs.length)
      .map(([slug, docs]) => subjectCard(
        allSubjects.find((subject) => subject.slug === slug)
          || { slug, nameEn: slug },
        docs,
      ));

    const bytes = shown.reduce((sum, doc) => sum + (Number(doc.size) || 0), 0);
    return `<div class="library">
        <div class="library__summary">
          <span><b>${allSubjects.length}</b> ${escapeHtml(t('library.subjectsWord'))}</span>
          <span><b>${shown.length}</b> ${escapeHtml(t('library.filesWord'))}</span>
          <span><b>${shown.filter((doc) => doc.published).length}</b> ${escapeHtml(t('documents.published'))}</span>
          <span dir="ltr"><b>${escapeHtml(formatBytes(bytes))}</b></span>
        </div>
        ${cards.join('')}
      </div>`;
  },
});

/* createView(...).reload() returns the reload PROMISE. Holding that as `view`
   leaves view.data undefined and view.refresh missing, so the search box, the
   refresh button and "New version" would all fail silently. */
void view.reload();

/* ------------------------------------------------------------ option lists */

function fillPickers() {
  if (subjectSelect && !subjectSelect.options.length) {
    subjectSelect.innerHTML = allSubjects
      .map((subject) => `<option value="${escapeHtml(subject.slug)}">${escapeHtml(subjectLabel(subject))}</option>`)
      .join('');
  }
  if (groupSelect && !groupSelect.options.length) {
    groupSelect.innerHTML = allGroups
      .map((group) => `<option value="${escapeHtml(group.name)}">${escapeHtml(group.name)}</option>`)
      .join('');
  }
}

/* Re-reading the store is what makes a delete real: the row is gone from the
   server, not just from this screen. */
async function refresh(message) {
  invalidateApi(['/api/admin/documents', '/api/documents', '/api/admin/subjects']);
  await view.reload();
  if (message) showMessage('adminLibraryMessage', message, 'success');
}
/* ------------------------------------------------------------------ actions */

document.getElementById('adminLibrary').addEventListener('click', async (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  try {
    if (button.dataset.publish) {
      const next = button.dataset.next === 'true';
      await api.patch(`/api/admin/documents/${encodeURIComponent(button.dataset.publish)}`, { published: next });
      toast(t('msg.saved'), 'success');
      await refresh();
    } else if (button.dataset.deleteDocument) {
      /* One click never deletes: the same confirmation the rest of the admin area uses. */
      if (!confirmDialog(t('msg.confirmDelete', { name: button.dataset.name }))) return;
      setBusy(button, true, t('msg.deleting'));
      await api.del(`/api/admin/documents/${encodeURIComponent(button.dataset.deleteDocument)}`);
      toast(t('msg.documentDeleted'), 'success');
      await refresh();
    } else if (button.dataset.deleteSubject) {
      if (!confirmDialog(t('msg.confirmDelete', { name: button.dataset.name }))) return;
      setBusy(button, true, t('msg.deleting'));
      await api.del(`/api/admin/subjects/${encodeURIComponent(button.dataset.deleteSubject)}`);
      toast(t('msg.deleted'), 'success');
      await refresh();
    } else if (button.dataset.replace) {
      stageReplacement(button.dataset.replace);
    }
  } catch (error) {
    /* The backend refuses to delete a subject that still holds documents. That
       message is shown as it is, rather than being swallowed into a generic error. */
    showMessage('adminLibraryMessage', serverText(error.message, { status: error.status }), 'error');
  }
});

/**
 * Stage a new version of an existing file.
 *
 * This does not upload anything by itself: it fills the form with the same subject,
 * groups and folder, ticks "keep the previous version", and says so. The administrator
 * still picks the file and presses Upload, and the server decides what "replace"
 * means. Nothing is overwritten from here.
 */
function stageReplacement(id) {
  const doc = (view.data?.documents || []).find((row) => row.id === id);
  if (!doc) return;
  if (!confirmDialog(t('msg.confirmNewVersion', { name: doc.displayName }))) return;

  if (subjectSelect) subjectSelect.value = doc.subject;
  if (groupSelect) {
    for (const option of groupSelect.options) {
      option.selected = (doc.groups || [doc.group]).includes(option.value);
    }
  }
  if (weekInput) weekInput.value = String(doc.weekNumber || 1);
  if (kindSelect) kindSelect.value = doc.sessionKind || 'lecture';
  if (lectureInput) lectureInput.value = String(doc.lectureNumber || 1);
  if (titleInput) titleInput.value = doc.displayName;
  if (keepPreviousInput) keepPreviousInput.checked = true;

  if (banner) {
    banner.innerHTML = `<div class="notice notice--info" role="status">${svg('info')}
        <p class="notice__body">${escapeHtml(t('admin.libraryReplaceBanner', { name: doc.displayName }))}</p></div>`;
    banner.hidden = false;
  }
  fileInput?.focus();
  form?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function clearReplacement() {
  if (banner) { banner.hidden = true; banner.innerHTML = ''; }
  if (keepPreviousInput) keepPreviousInput.checked = false;
}

document.getElementById('libraryUploadReset')?.addEventListener('click', () => {
  form?.reset();
  clearReplacement();
  if (fileList) fileList.innerHTML = '';
  showMessage('libraryUploadMessage', '', 'success');
});
/* ------------------------------------------------------------------- upload */

function paintChosenFiles() {
  const chosen = [...(fileInput?.files || [])];
  if (!fileList) return;
  fileList.innerHTML = chosen
    .map((file) => `<li class="dropzone__file">${escapeHtml(file.name)}</li>`)
    .join('');
}
fileInput?.addEventListener('change', paintChosenFiles);
dropzone?.addEventListener('dragover', (event) => event.preventDefault());
dropzone?.addEventListener('drop', (event) => {
  event.preventDefault();
  if (!fileInput) return;
  fileInput.files = event.dataTransfer?.files || null;
  paintChosenFiles();
});

form?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const chosen = [...(fileInput?.files || [])];
  if (!chosen.length) return showMessage('libraryUploadMessage', t('msg.pickFileFirst'), 'error');

  const selectedGroups = [...(groupSelect?.selectedOptions || [])].map((option) => option.value);
  if (!selectedGroups.length) return showMessage('libraryUploadMessage', t('msg.groupRequired'), 'error');

  setBusy(submitButton, true, t('msg.uploading'));
  let saved = 0;
  let kept = 0;
  try {
    for (const file of chosen) {
      const result = await api.post('/api/admin/documents', {
        groups: selectedGroups,
        subject: subjectSelect?.value || '',
        displayName: (titleInput?.value || '').trim() || file.name,
        published: Boolean(publishedInput?.checked),
        weekNumber: String(weekInput?.value || '1'),
        sessionKind: String(kindSelect?.value || 'lecture'),
        lectureNumber: String(lectureInput?.value || '1'),
        /* Only meaningful when the upload lands on an occupied slot; the server
           ignores it otherwise, so an ordinary upload is unaffected. */
        keepPrevious: Boolean(keepPreviousInput?.checked),
        archivePrevious: true,
        fileName: file.name,
        fileBase64: await toBase64(file),
      });
      saved += 1;
      if (result?.versioned) kept += 1;
    }

    form.reset();
    paintChosenFiles();
    clearReplacement();
    showMessage('libraryUploadMessage',
      kept ? `${t('msg.versionKept')} (${kept})` : `${t('msg.documentsSaved')} (${saved})`,
      'success');
    toast(kept ? t('msg.versionKept') : t('msg.documentsSaved'), 'success');
    await refresh();
  } catch (error) {
    showMessage('libraryUploadMessage', serverText(error.message, { status: error.status }), 'error');
  } finally {
    setBusy(submitButton, false);
  }
});

/* Search and refresh only re-read what is already loaded. */
let timer = 0;
searchInput?.addEventListener('input', () => {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => view.refresh(), 200);
});
document.getElementById('adminLibraryRefresh')?.addEventListener('click', () => {
  clearReplacement();
  view.reload();
});
