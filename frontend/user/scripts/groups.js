/**
 * /user/groups/ - pick a group and read what this group has published.
 *
 * Two endpoints with two clear jobs:
 *   /api/user/groups  the caller's own group (never anyone else's)
 *   /api/public/groups the joinable names, which are deliberately public
 * A join request re-reads both and repaints, so the state after the click is
 * never a guess.
 */
import { bootChrome } from '/shared/shell.js';
import { api } from '/shared/api.js';
import { escapeHtml, svg, formatDate, showMessage, setBusy, confirmDialog, toast } from '/shared/ui.js';
import { t, kindLabel } from '/shared/i18n.js';
import { requireSignIn, currentUser, permissions } from '/shared/session.js';
import { createView } from '/shared/ui/view.js';
import { invalidateApi } from '/shared/api.js';

await bootChrome({ area: 'user', active: 'groups' });

const session = await requireSignIn({ redirectTo: '/user/signin/' });
if (!session) throw new Error('redirecting');

const user = currentUser();

if (user && !user.confirmed) {
  document.getElementById('userBanner').innerHTML =
    `<div class="notice notice--warning" role="status">${svg('clock')}
      <p class="notice__body">${escapeHtml(t('user.pendingNotice'))}</p></div>`;
}

/**
 * Whether this viewer may open this group, and what the card should offer.
 *
 * The answer comes from /api/user/groups, which returns the caller's own group
 * and nothing else, so "is this mine" is the server's statement rather than
 * anything read out of the URL. It is still only a display decision: the records
 * below are fetched from /api/user/records, which ignores any group the client
 * asks for and always serves req.user.group.
 *
 *   staff   -> every group is open
 *   student -> own approved group open, every other group locked
 */
function accessFor(name, mineNames) {
  if (permissions().isAdmin) return { open: true, href: '/admin/groups/' };
  if (!mineNames.has(name)) return { open: false, joinable: true };
  return mine.confirmed
    ? { open: true, href: '#group-content' }
    : { open: false, pending: true };
}

let catalogue = [];
let mine = { groups: [], currentGroup: '', confirmed: false };

const groupView = createView('#groupCards', {
  load: async () => {
    [mine, catalogue] = await Promise.all([
      api.get('/api/user/groups'),
      api.get('/api/public/groups'),
    ]);
    return catalogue;
  },
  isEmpty: (data) => !(data?.groups || []).length,
  empty: { icon: 'users', titleKey: 'msg.empty', bodyKey: 'msg.emptyBody' },
  render: (data) => {
    const mineNames = new Set((mine.groups || []).map((row) => row.name));
    return data.groups
      .map((group) => {
        const isMine = mineNames.has(group.name);
        const isPending = group.name === mine.currentGroup && !mine.confirmed;
        const access = accessFor(group.name, mineNames);
        /* One control per card, and never a sign-in prompt here: this page is
           already behind a session, so a visitor never reaches it at all. */
        const action = access.open
          ? `<a class="btn btn--secondary btn--sm" href="${access.href}">${svg('arrow-right')}
               <span>${escapeHtml(t('action.open'))}</span></a>`
          : access.joinable
            ? /* Asking to join stays available: it is the existing request flow,
                 and it changes nothing until an administrator approves it. */
              `<button class="btn btn--secondary btn--sm" type="button"
                 data-join="${escapeHtml(group.name)}">${svg('plus')}
                 <span>${escapeHtml(t('groups.join'))}</span></button>`
            : `<span class="badge badge--outline">${svg(access.pending ? 'clock' : 'lock')}
               ${escapeHtml(access.pending ? t('user.needApproval') : t('state.locked'))}</span>`;
        return `<article class="card card--group${access.open ? '' : ' is-locked'}">
        <div class="card__head">
          <h3 class="card__title" dir="auto">${escapeHtml(group.name)}</h3>
          ${
            isMine && mine.confirmed
              ? `<span class="badge badge--success">${svg('check')}${escapeHtml(
                  t('state.confirmed')
                )}</span>`
              : isPending
                ? `<span class="badge badge--warning">${escapeHtml(t('user.needApproval'))}</span>`
                : ''
          }
        </div>
        ${group.description ? `<p class="muted small">${escapeHtml(group.description)}</p>` : ''}
        ${access.open ? '' : `<p class="muted small">${escapeHtml(t('groups.lockedNote'))}</p>`}
        <div class="card__foot">${action}</div>
      </article>`;
      })
      .join('');
  },
}).reload();

document.getElementById('groupCards').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-join]');
  if (!button) return;
  const group = button.dataset.join;
  if (!confirmDialog(t('confirm.joinGroup', { group }))) return;

  setBusy(button, true, t('msg.sending'));
  try {
    await api.post('/api/user/group-request', { group });
    /* The server changed this account, so every cached read for it is dropped
       and the page re-reads from scratch rather than showing a stale state. */
    invalidateApi(['/api/user', '/api/auth/me']);
    showMessage('groupMessage', t('groups.requestSent'), 'success');
    toast(t('groups.requestSent'), 'success');
    await groupView.reload();
  } catch (error) {
    showMessage('groupMessage', error.message, 'error');
    setBusy(button, false);
  }
});

/* --------------------------------------------------------- group content */

const contentView = createView('#groupRecords', {
  load: () => {
    if (!user?.permissions?.canReadGroupContent) {
      const error = new Error(t('user.pendingNotice'));
      error.code = 'NOT_APPROVED';
      throw error;
    }
    return api.get('/api/user/records');
  },
  isEmpty: (data) => !(data?.records || []).length,
  empty: { icon: 'list-checks', titleKey: 'user.noContentTitle', bodyKey: 'user.noContentBody' },
  render: (data) => `<ul class="rows card card--flush">${data.records
    .map(
      (record) => `<li class="row">
      <span class="tile__icon">${svg('list-checks')}</span>
      <span class="row__main">
        <span class="row__title">${escapeHtml(record.title)}</span>
        ${record.summary || record.body ? `<span class="row__sub">${escapeHtml(record.summary || record.body)}</span>` : ''}
      </span>
      <span class="row__meta">
        ${record.kind ? `<span class="badge">${escapeHtml(kindLabel(record.kind))}</span>` : ''}
        ${record.dueDate ? `<span class="badge badge--warning">${escapeHtml(formatDate(record.dueDate))}</span>` : ''}
      </span>
    </li>`
    )
    .join('')}</ul>`,
  error: (err) => (err?.code === 'NOT_APPROVED'
    ? { icon: 'lock', titleKey: 'user.pendingNotice', bodyKey: 'user.pendingBody' }
    : {}),
});

contentView.reload();
