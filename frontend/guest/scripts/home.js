/**
 * The public landing page.
 *
 * Data flow, in one direction and nowhere else:
 *
 *     /api/public/assessments, /api/public/groups, /api/public/site
 *        -> one view each (shared/ui/view.js)
 *        -> the three regions declared in guest/index.html
 *
 * There is no card in the markup and no sample row in this file: every tile
 * below exists because the API returned it.
 */
import { bootChrome } from '/shared/shell.js';
import { api } from '/shared/api.js';
import { escapeHtml, svg, formatDate } from '/shared/ui.js';
import { t, applyI18n } from '/shared/i18n.js';
import { currentUser, permissions, loadSession, onSessionChange } from '/shared/session.js';
import { createView } from '/shared/ui/view.js';

/* Admin preview: /?preview=visitor renders the page exactly as a visitor receives
   it. Nothing is impersonated and no permission is bypassed. */
const preview = new URLSearchParams(window.location.search).get('preview') === 'visitor';

/* There is deliberately no session redirect here any more. `/` is the one
   canonical Home for every role: a guest, a student and an admin all stay on this
   page, keep their session, and choose where to go next from the navigation.
   Signing out is the only thing that ends a session. */
await bootChrome({ area: 'guest', active: 'home', preview });

/* The hero is the public sign-in card. It is shown to a visitor and hidden to
   anyone who already has a session, and it is re-evaluated on every session
   change, so signing in or out repaints it without a page reload. */
function syncHero() {
  const hero = document.getElementById('guestHero');
  if (!hero) return;
  const signedIn = Boolean(currentUser());
  hero.hidden = signedIn;
  /* The card carries the page's only <h1>. When it is hidden the page needs one,
     or the document loses its top-level heading for assistive technology. */
  if (signedIn && !document.getElementById('guestSignedInTitle')) {
    const heading = document.createElement('h1');
    heading.id = 'guestSignedInTitle';
    heading.dataset.i18n = 'guest.signedInTitle';
    hero.parentNode.insertBefore(heading, hero);
    /* Translates the new node in place, so it matches the active language and
       follows every later language change like the static markup does. */
    applyI18n(heading);
  } else if (!signedIn) {
    document.getElementById('guestSignedInTitle')?.remove();
  }
}

syncHero();
onSessionChange(() => {
  syncHero();
  void groupsView?.reload();
});

if (preview) {
  document.getElementById('previewBanner').innerHTML =
    `<div class="notice notice--info" role="status">${svg('eye')}
      <p class="notice__body">${escapeHtml(t('guest.previewNotice'))}</p></div>`;
  /* The landing hero only exists to ask a visitor to sign in, so it would
     contradict the staff header a signed-in previewer already has. */
  loadSession({ force: true }).then(({ user }) => {
    if (user) document.getElementById('guestHero')?.setAttribute('hidden', '');
  });
}

/* ------------------------------------------------------------ assessments */

createView('#publicAssessments', {
  load: () => api.get('/api/public/assessments'),
  isEmpty: (data) => !(data?.assessments || []).length,
  empty: { icon: 'list-checks', titleKey: 'msg.empty', bodyKey: 'msg.emptyBody' },
  skeleton: () => '<p class="skeleton skeleton--block"></p><p class="skeleton skeleton--block"></p>',
  render: (data) => {
    const rows = (data.assessments || []).slice(0, 5);
    return `<ul class="rows card card--flush">${rows
      .map(
        (item) => `<li class="row">
        <span class="tile__icon tile__icon--info">${svg('list-checks')}</span>
        <span class="row__main">
          <span class="row__title">${escapeHtml(item.title)}</span>
          ${item.summary ? `<span class="row__sub">${escapeHtml(item.summary)}</span>` : ''}
        </span>
        <span class="row__meta">
          ${item.group ? `<span class="badge">${escapeHtml(item.group)}</span>` : ''}
          ${item.kind ? `<span class="badge badge--outline">${escapeHtml(item.kind)}</span>` : ''}
          ${item.dueDate ? `<span class="badge badge--warning">${escapeHtml(formatDate(item.dueDate))}</span>` : ''}
        </span>
      </li>`
      )
      .join('')}</ul>`;
  },
}).reload();

/* --------------------------------------------------------------- group access */
/**
 * What the Home page may offer for one group, given the session the server
 * resolved. This is a *display* decision only. The real gate is on the server:
 * every group-scoped read is filtered by req.user.group, and the public route
 * exposes names and descriptions only - never group content.
 *
 *   staff   -> every group is reachable
 *   student -> their own approved group only
 *   guest   -> the sign-in prompt
 */
function groupAccess(name) {
  const user = currentUser();
  if (user && permissions().isAdmin) return { open: true, href: '/admin/groups/' };
  if (user) {
    return user.group === name && user.confirmed
      ? { open: true, href: '/user/groups/' }
      : { open: false, icon: user.group === name ? 'clock' : 'lock' };
  }
  return { open: false, icon: 'lock', href: '/user/signin/' };
}

/* Declared before syncHero so the session listener below can repaint it. */
let groupsView = null;

/* ----------------------------------------------------------------- groups */

groupsView = createView('#publicGroups', {
  load: () => api.get('/api/public/groups'),
  isEmpty: (data) => !(data?.groups || []).length,
  empty: { icon: 'users', titleKey: 'msg.empty', bodyKey: 'msg.emptyBody' },
  render: (data) =>
    data.groups
      .map((group) => {
        const access = groupAccess(group.name);
        return `<article class="card card--group${access.open ? '' : ' is-locked'}">
      <h3 class="card__title" dir="auto">${escapeHtml(group.name)}</h3>
      ${group.description ? `<p class="muted small">${escapeHtml(group.description)}</p>` : ''}
      <div class="card__foot">
        ${
          access.open
            ? `<a class="btn btn--secondary btn--sm" href="${access.href}">${svg('arrow-right')}
                <span>${escapeHtml(t('action.open'))}</span></a>`
            : `<span class="badge badge--outline">${svg(access.icon)}
                ${escapeHtml(t('state.locked'))}</span>`
        }
      </div>
    </article>`;
      })
      .join(''),
});
void groupsView.reload();
