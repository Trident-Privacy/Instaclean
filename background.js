const CSRF_STORAGE_KEY = 'instaclean_csrf_token';
const APP_ID_STORAGE_KEY = 'instaclean_app_id';
const CLAIM_STORAGE_KEY = 'instaclean_www_claim';
const USER_ID_STORAGE_KEY = 'instaclean_user_id';
const LOCKED_STORAGE_KEY = 'instaclean_locked';
const APP_TAB_ID_KEY = 'instaclean_app_tab_id';
const DNR_RULE_ID = 1;

const ALLOWED_INITIATORS = new Set(['https://www.instagram.com']);
const IG_API_FILTER = {
  urls: [
    'https://www.instagram.com/api/*',
    'https://www.instagram.com/graphql/*',
    'https://www.instagram.com/ajax/*'
  ]
};

const ACTIVITY_URLS = {
  likes: 'https://www.instagram.com/your_activity/interactions/likes/',
  comments: 'https://www.instagram.com/your_activity/interactions/comments/'
};

const DIRECT_INBOX_URL = 'https://www.instagram.com/direct/inbox/';

let inMemoryLocked = true;
let lockGeneration = 0;

function isValidAsciiToken(value, minLen = 8, maxLen = 256) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length >= minLen && trimmed.length <= maxLen && /^[\x21-\x7E]+$/.test(trimmed);
}

function parseCookieValue(cookieHeader, key) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return '';
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === key) return part.slice(idx + 1).trim();
  }
  return '';
}

async function ensureScopedDnrRule() {
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [DNR_RULE_ID],
      addRules: [
        {
          id: DNR_RULE_ID,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              {
                header: 'Origin',
                operation: 'set',
                value: 'https://www.instagram.com'
              },
              {
                header: 'Referer',
                operation: 'set',
                value: 'https://www.instagram.com/'
              }
            ]
          },
          condition: {
            urlFilter: '||www.instagram.com/api/v1/',
            initiatorDomains: [chrome.runtime.id],
            resourceTypes: ['xmlhttprequest']
          }
        }
      ]
    });
  } catch {
    void 0;
  }
}

async function initSessionSecurity(forceLock = false) {
  try {
    if (chrome.storage.session.setAccessLevel) {
      await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    }
  } catch {
    void 0;
  }
  await ensureScopedDnrRule();
  try {
    if (forceLock) {
      lockGeneration += 1;
      inMemoryLocked = true;
      await chrome.storage.session.set({ [LOCKED_STORAGE_KEY]: true });
      await chrome.storage.session.remove([
        CSRF_STORAGE_KEY,
        APP_ID_STORAGE_KEY,
        CLAIM_STORAGE_KEY,
        USER_ID_STORAGE_KEY
      ]);
    } else {
      const res = await chrome.storage.session.get(LOCKED_STORAGE_KEY);
      if (res[LOCKED_STORAGE_KEY] === undefined) {
        inMemoryLocked = true;
        await chrome.storage.session.set({ [LOCKED_STORAGE_KEY]: true });
      } else {
        inMemoryLocked = Boolean(res[LOCKED_STORAGE_KEY]);
      }
    }
  } catch {
    inMemoryLocked = true;
  }
}

function readPublicIgSessionFromPage() {
  if (window.location.origin !== 'https://www.instagram.com') return null;
  const raw = document.cookie || '';
  const out = { csrfToken: '', userId: '' };
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 'csrftoken') out.csrfToken = v;
    else if (k === 'ds_user_id') out.userId = v;
  }
  return out;
}

async function detectSessionFromOpenIgTab() {
  try {
    const igTabs = await chrome.tabs.query({ url: ['https://www.instagram.com/*'] });
    for (const tab of igTabs) {
      if (!tab || tab.id === undefined) continue;
      if (!tab.url || !tab.url.startsWith('https://www.instagram.com/')) continue;
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: readPublicIgSessionFromPage
      });
      const data = results && results[0] ? results[0].result : null;
      if (data && isValidAsciiToken(data.csrfToken, 16, 128)) {
        const toStore = { [CSRF_STORAGE_KEY]: data.csrfToken };
        if (/^\d{1,30}$/.test(data.userId || '')) {
          toStore[USER_ID_STORAGE_KEY] = data.userId;
        }
        await chrome.storage.session.set(toStore);
        return toStore;
      }
    }
  } catch {
    void 0;
  }
  return null;
}

function waitForTabComplete(tabId, expectedPrefix, timeoutMs = 18000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (updatedTabId, info, tab) => {
      if (updatedTabId === tabId && info.status === 'complete' && tab && tab.url && tab.url.startsWith(expectedPrefix)) {
        setTimeout(finish, 2200);
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (t) => {
      if (chrome.runtime.lastError || !t) {
        finish();
        return;
      }
      if (t.status === 'complete' && t.url && t.url.startsWith(expectedPrefix)) {
        setTimeout(finish, 900);
      }
    });
  });
}

async function ensureActivityTab(mode, activate = true) {
  const targetUrl = ACTIVITY_URLS[mode];
  if (!targetUrl) {
    throw new Error('Invalid activity mode.');
  }
  const baseNoSlash = targetUrl.replace(/\/$/, '');
  const existing = await chrome.tabs.query({
    url: [`${baseNoSlash}`, `${baseNoSlash}/*`, `${baseNoSlash}?*`]
  });
  if (existing.length > 0 && existing[0].id !== undefined) {
    if (activate) {
      await chrome.tabs.update(existing[0].id, { active: true });
    }
    return chrome.tabs.get(existing[0].id);
  }
  const tab = await chrome.tabs.create({ url: targetUrl, active: activate });
  if (!tab || tab.id === undefined) {
    throw new Error('Could not open Instagram Your Activity tab.');
  }
  await waitForTabComplete(tab.id, baseNoSlash, 18000);
  return chrome.tabs.get(tab.id);
}

async function findOpenDirectThreadTab(activate = true) {
  const threadTabs = await chrome.tabs.query({
    url: ['https://www.instagram.com/direct/t/*']
  });
  if (threadTabs.length > 0 && threadTabs[0].id !== undefined) {
    if (activate) {
      await chrome.tabs.update(threadTabs[0].id, { active: true });
    }
    return chrome.tabs.get(threadTabs[0].id);
  }
  return null;
}

async function openOrFocusDirectInbox() {
  const existing = await chrome.tabs.query({
    url: ['https://www.instagram.com/direct/*']
  });
  if (existing.length > 0 && existing[0].id !== undefined) {
    await chrome.tabs.update(existing[0].id, { active: true });
    return chrome.tabs.get(existing[0].id);
  }
  const tab = await chrome.tabs.create({ url: DIRECT_INBOX_URL, active: true });
  return tab;
}

// =========================================================================
// Injected strictly into https://www.instagram.com/your_activity/interactions/{likes|comments}/
// =========================================================================
async function runActivityBatchOnPage(mode, batchSize) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const safeBatch = Math.max(1, Math.min(25, Math.trunc(Number(batchSize) || 10)));
  const actionRe = mode === 'comments' ? /^delete(\s*\(\d+\))?$/i : /^unlike(\s*\(\d+\))?$/i;
  const confirmRe = mode === 'comments' ? /^delete$/i : /^unlike$/i;

  const expectedPagePrefix = mode === 'comments'
    ? 'https://www.instagram.com/your_activity/interactions/comments'
    : 'https://www.instagram.com/your_activity/interactions/likes';
  if (!window.location.href.startsWith(expectedPagePrefix)) {
    return { ok: false, error: `Tab is not on Instagram Your Activity ${mode} page.` };
  }

  async function waitFor(fn, timeoutMs = 6000, intervalMs = 250) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = fn();
      if (val && (!Array.isArray(val) || val.length > 0)) return val;
      await sleep(intervalMs);
    }
    return fn();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isClickable(el) {
    if (!el || !el.isConnected) return false;
    if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'checkbox') {
      return true;
    }
    if (el.getAttribute('tabindex') === '0') return true;
    const style = window.getComputedStyle(el);
    return style.cursor === 'pointer';
  }

  function findClickableAncestor(el) {
    let cur = el;
    for (let i = 0; i < 6 && cur && cur !== document.body; i += 1) {
      if (isClickable(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function humanClick(el) {
    if (!el) return;
    const target = findClickableAncestor(el) || el;
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    const opts = { bubbles: true, cancelable: true, view: window };
    target.dispatchEvent(new PointerEvent('pointerdown', opts));
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new PointerEvent('pointerup', opts));
    target.dispatchEvent(new MouseEvent('mouseup', opts));
    target.click();
  }

  function findActionControl(regex, root = document, { preferBottom = false } = {}) {
    const matches = [];
    const nodes = root.querySelectorAll('button, [role="button"], [tabindex="0"], span, div');
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      if (el.children.length > 1) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 28) continue;
      if (!regex.test(txt)) continue;
      const clickable = findClickableAncestor(el);
      if (!clickable || !isVisible(clickable)) continue;
      const rect = clickable.getBoundingClientRect();
      matches.push({ clickable, rect });
    }
    if (matches.length === 0) return null;
    if (preferBottom) {
      matches.sort((a, b) => b.rect.top - a.rect.top);
    } else {
      matches.sort((a, b) => a.rect.top - b.rect.top);
    }
    return matches[0].clickable;
  }

  function detectErrorOrRateLimit() {
    const nodes = document.querySelectorAll('[role="dialog"], [role="alert"], [role="status"]');
    for (const dlg of nodes) {
      if (!isVisible(dlg)) continue;
      const txt = (dlg.textContent || '').toLowerCase();
      if (
        txt.includes('try again later') ||
        txt.includes('something went wrong') ||
        txt.includes('we limit how often') ||
        txt.includes('action blocked')
      ) {
        return txt.slice(0, 140);
      }
    }
    return null;
  }

  function findUncheckedItems() {
    const dedupe = (elements) => {
      const out = [];
      for (const el of elements) {
        if (!el || !isVisible(el)) continue;
        const target = findClickableAncestor(el) || el;
        if (!isVisible(target)) continue;
        if (target.getAttribute('aria-checked') === 'true') continue;
        const rect = target.getBoundingClientRect();
        if (rect.top < 110 || rect.left < 200) continue;
        if (out.some((prev) => prev === target || prev.contains(target) || target.contains(prev))) continue;
        out.push(target);
      }
      return out;
    };

    const p1 = dedupe([...document.querySelectorAll('input[type="checkbox"]')].filter((cb) => !cb.checked && !cb.disabled));
    if (p1.length > 0) return { items: p1, strategy: 'input-checkbox' };

    const p2 = dedupe([...document.querySelectorAll('[role="checkbox"]')].filter((cb) => cb.getAttribute('aria-checked') !== 'true'));
    if (p2.length > 0) return { items: p2, strategy: 'role-checkbox' };

    const p3 = dedupe(document.querySelectorAll('[aria-label="Toggle checkbox"], [aria-label*="checkbox" i], svg[aria-label*="Toggle" i]'));
    if (p3.length > 0) return { items: p3, strategy: 'aria-label' };

    const bloksIcons = [...document.querySelectorAll('[data-bloks-name="ig.components.Icon"]')].filter((icon) => {
      const inlineStyle = (icon.getAttribute('style') || '').toLowerCase();
      const computed = window.getComputedStyle(icon);
      const mask = (computed.maskImage || computed.webkitMaskImage || computed.backgroundImage || '').toLowerCase();
      return (
        inlineStyle.includes('circle__outline') ||
        inlineStyle.includes('circle-outline') ||
        mask.includes('circle__outline') ||
        mask.includes('circle-outline')
      );
    });
    const p4 = dedupe(bloksIcons);
    if (p4.length > 0) return { items: p4, strategy: 'bloks-circle-icon' };

    const visualCircles = [];
    const allDivs = document.querySelectorAll('div, span, svg');
    for (const el of allDivs) {
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top < 140 || rect.left < 220 || rect.bottom > window.innerHeight - 60) continue;
      if (rect.width < 16 || rect.width > 36 || Math.abs(rect.width - rect.height) > 4) continue;
      const style = window.getComputedStyle(el);
      const isCircle = style.borderRadius === '50%' || parseFloat(style.borderRadius) >= 10;
      const hasBorder = parseFloat(style.borderTopWidth) >= 1 && style.borderTopStyle !== 'none';
      const bg = style.backgroundColor || '';
      const isUnfilled = bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent' || bg === 'rgb(0, 0, 0)';
      if (isCircle && hasBorder && isUnfilled && findClickableAncestor(el)) {
        visualCircles.push(el);
      }
    }
    const p5 = dedupe(visualCircles);
    if (p5.length > 0) return { items: p5, strategy: 'visual-circle' };

    return { items: [], strategy: 'none' };
  }

  const initialErr = detectErrorOrRateLimit();
  if (initialErr) {
    return { ok: false, rateLimited: true, error: `Instagram notice: ${initialErr}` };
  }

  const bodyText = (document.body ? document.body.innerText : '').toLowerCase();
  if (
    bodyText.includes("you haven't liked anything") ||
    bodyText.includes("you haven't commented on anything") ||
    bodyText.includes('no results')
  ) {
    return { ok: true, removed: 0, done: true };
  }

  let found = findUncheckedItems();
  const alreadySelecting = Boolean(findActionControl(/^cancel$/i));
  if (found.items.length === 0 && !alreadySelecting) {
    const selectBtn = await waitFor(() => findActionControl(/^select$/i, document, { preferBottom: false }), 7000, 300);
    if (!selectBtn) {
      return {
        ok: false,
        error: 'Could not find the "Select" button on Instagram Your Activity. Make sure the page finished loading and you are logged in.'
      };
    }
    humanClick(selectBtn);
    found = await waitFor(() => {
      const res = findUncheckedItems();
      return res.items.length > 0 ? res : null;
    }, 5000, 250) || { items: [], strategy: 'none' };
  }

  if (found.items.length === 0) {
    window.scrollBy(0, 600);
    await sleep(1200);
    found = findUncheckedItems();
  }

  if (found.items.length === 0) {
    return {
      ok: true,
      removed: 0,
      done: true,
      note: 'No selectable checkboxes found after clicking Select. If items are visible on screen, scroll the Instagram tab slightly and try again.'
    };
  }

  const toClick = found.items.slice(0, safeBatch);
  let selectedCount = 0;
  for (const el of toClick) {
    try {
      humanClick(el);
      selectedCount += 1;
    } catch {
      void 0;
    }
    await sleep(220 + Math.floor(Math.random() * 140));
  }

  if (selectedCount === 0) {
    return { ok: false, error: 'Could not click any selectable items.' };
  }

  const actionBtn = await waitFor(
    () => findActionControl(actionRe, document, { preferBottom: true }),
    4500,
    250
  );
  if (!actionBtn) {
    return {
      ok: false,
      error: `Selected ${selectedCount} item(s) via ${found.strategy}, but could not find the bottom "${mode === 'comments' ? 'Delete' : 'Unlike'}" button.`
    };
  }
  humanClick(actionBtn);

  const confirmBtn = await waitFor(() => {
    const dialogs = document.querySelectorAll('[role="dialog"]');
    for (const dlg of dialogs) {
      if (!isVisible(dlg)) continue;
      const btn = findActionControl(confirmRe, dlg, { preferBottom: true });
      if (btn) return btn;
    }
    return null;
  }, 5000, 250);

  if (!confirmBtn) {
    return {
      ok: false,
      error: `Clicked "${mode === 'comments' ? 'Delete' : 'Unlike'}", but could not find the confirmation dialog button.`
    };
  }
  humanClick(confirmBtn);
  await sleep(2000);

  const postErr = detectErrorOrRateLimit();
  if (postErr) {
    return { ok: false, rateLimited: true, error: `Instagram notice after submit: ${postErr}` };
  }

  return { ok: true, removed: selectedCount, done: false, strategy: found.strategy };
}

// =========================================================================
// Injected strictly into https://www.instagram.com/direct/t/*
// Unsends 1 own message per step with full diagnostics & bulletproof 3rd-button click
// =========================================================================
async function runDirectUnsendStepOnPage(keyword = '') {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cleanKeyword = String(keyword || '').trim().toLowerCase();

  if (!window.location.href.startsWith('https://www.instagram.com/direct/t/')) {
    return { ok: false, error: 'Open a specific Instagram DM chat first (URL must be instagram.com/direct/t/...).' };
  }

  function isRendered(el, allowZeroOpacity = false) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (!allowZeroOpacity && style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findClickableAncestor(el) {
    let cur = el;
    for (let i = 0; i < 6 && cur && cur !== document.body; i += 1) {
      if (
        cur.tagName === 'BUTTON' ||
        cur.getAttribute('role') === 'button' ||
        cur.getAttribute('role') === 'menuitem' ||
        cur.getAttribute('tabindex') === '0' ||
        window.getComputedStyle(cur).cursor === 'pointer'
      ) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function hoverEl(el) {
    if (!el || !el.isConnected) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + Math.min(rect.width / 2, 40);
    const cy = rect.top + Math.min(rect.height / 2, 40);
    const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window };
    el.dispatchEvent(new PointerEvent('pointerover', opts));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...opts, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mouseover', opts));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mousemove', opts));
  }

  function clickClean(el) {
    if (!el || !el.isConnected) return;
    const target = findClickableAncestor(el) || el;
    try { target.focus(); } catch { void 0; }
    target.click();
  }

  async function clickModalButtonReliably(btn, dlg) {
    if (!btn || !btn.isConnected) return;
    try { btn.focus(); } catch { void 0; }
    btn.click();
    await sleep(350);
    if (btn.isConnected && (!dlg || dlg.isConnected)) {
      const opts = { bubbles: true, cancelable: true, view: window };
      btn.dispatchEvent(new PointerEvent('pointerdown', opts));
      btn.dispatchEvent(new MouseEvent('mousedown', opts));
      btn.dispatchEvent(new PointerEvent('pointerup', opts));
      btn.dispatchEvent(new MouseEvent('mouseup', opts));
      btn.dispatchEvent(new MouseEvent('click', opts));
      await sleep(350);
    }
    if (btn.isConnected && (!dlg || dlg.isConnected)) {
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
    }
  }

  async function waitFor(fn, timeoutMs = 2500, intervalMs = 120) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const v = fn();
      if (v) return v;
      await sleep(intervalMs);
    }
    return fn();
  }

  function findChatContainer() {
    const grids = [...document.querySelectorAll('[role="grid"]')].filter((g) => isRendered(g, true));
    grids.sort((a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left);
    const grid = grids[0] || document.body;

    // Search BOTH descendants AND ancestors of grid (and right-pane scrollable divs) for the real scroller
    const candidates = [];
    const check = (el) => {
      if (!el || el === document.body || el === document.documentElement) return;
      if (!isRendered(el, true)) return;
      const s = window.getComputedStyle(el);
      const canScroll = (s.overflowY === 'auto' || s.overflowY === 'scroll' || s.overflowY === 'overlay') &&
        el.scrollHeight > el.clientHeight + 30;
      if (!canScroll) return;
      const r = el.getBoundingClientRect();
      if (r.width < 260 || r.height < 200) return;
      candidates.push({ el, delta: el.scrollHeight - el.clientHeight, left: r.left });
    };

    check(grid);
    grid.querySelectorAll('div').forEach(check);
    let cur = grid.parentElement;
    for (let i = 0; i < 10 && cur && cur !== document.body; i += 1) {
      check(cur);
      cur = cur.parentElement;
    }
    if (candidates.length === 0) {
      document.querySelectorAll('div').forEach((d) => {
        const r = d.getBoundingClientRect();
        if (r.left >= 280) check(d);
      });
    }
    candidates.sort((a, b) => b.delta - a.delta);
    const scroller = candidates.length > 0 ? candidates[0].el : grid;
    return { grid, scroller, gridCount: grids.length };
  }

  // Direction-proof upward scroll toward OLDER messages (never scrolls the wrong way!)
  async function scrollUpTowardOlderMessages(grid, scroller, stepPx = 320) {
    const visibleRows = [...grid.querySelectorAll('[role="row"]')]
      .filter((r) => isRendered(r, true) && r.getBoundingClientRect().height >= 16)
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

    const topRow = visibleRows[0] || null;
    const prevTopRowY = topRow ? topRow.getBoundingClientRect().top : null;
    const prevScrollTop = scroller.scrollTop;
    const prevScrollHeight = scroller.scrollHeight;

    // 1. Try scrollBy upward first; check if topRow actually moved DOWN (older messages coming in from top)
    scroller.scrollTop = prevScrollTop - stepPx;
    await sleep(180);

    let movedUp = false;
    if (topRow && topRow.isConnected && prevTopRowY !== null) {
      const newY = topRow.getBoundingClientRect().top;
      if (newY > prevTopRowY + 10) {
        movedUp = true; // topRow moved down on screen -> we scrolled UP toward older messages!
      } else if (newY < prevTopRowY - 10) {
        // Reversed container! Undo and scroll in the opposite scrollTop direction
        scroller.scrollTop = prevScrollTop + stepPx;
        await sleep(180);
        if (topRow.getBoundingClientRect().top > prevTopRowY + 10) {
          movedUp = true;
        }
      }
    }

    // 2. If scrollTop didn't move older messages into view, use scrollIntoView on the topmost row!
    if (!movedUp && topRow && topRow.isConnected) {
      topRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
      await sleep(350);
      if (prevTopRowY !== null && topRow.getBoundingClientRect().top > prevTopRowY + 10) {
        movedUp = true;
      }
    }

    // 3. Also dispatch wheel event on scroller so Instagram's lazy loader triggers
    scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -stepPx, bubbles: true, cancelable: true }));
    await sleep(900);

    const heightGrew = scroller.scrollHeight !== prevScrollHeight;
    const scrollChanged = scroller.scrollTop !== prevScrollTop;
    return movedUp || heightGrew || scrollChanged;
  }

  // Finds ALL visible clickable "Unsend" buttons (never excludes [role="dialog"] modals!)
  function findAllUnsendButtons(grid, excludeEl = null) {
    const seen = new Set();
    const results = [];
    const nodes = document.querySelectorAll('button, [role="button"], [role="menuitem"], span, div');
    for (const el of nodes) {
      const inModal = Boolean(el.closest('[role="dialog"], [role="alertdialog"]'));
      if (!inModal && grid && grid !== document.body && grid.contains(el)) continue;
      if (!isRendered(el, false)) continue;
      const txt = (el.textContent || '').trim();
      if (!/^unsend$/i.test(txt)) continue;
      // Ignore big wrapper containers
      const rect = el.getBoundingClientRect();
      if (rect.height > 100) continue;
      const clickable = findClickableAncestor(el) || (el.tagName === 'BUTTON' ? el : null);
      if (!clickable || !isRendered(clickable, false)) continue;
      if (excludeEl && (clickable === excludeEl || excludeEl.contains(clickable) || clickable.contains(excludeEl))) {
        continue;
      }
      if (seen.has(clickable)) continue;
      seen.add(clickable);
      const dlg = clickable.closest('[role="dialog"], [role="alertdialog"]');
      const inConfirmDialog = Boolean(dlg && /cancel/i.test(dlg.textContent || ''));
      const isNativeButton = clickable.tagName === 'BUTTON';
      results.push({ btn: clickable, dlg, inConfirmDialog, isNativeButton });
    }
    // Prioritize: confirmation modal with Cancel -> native <button> -> last in DOM (topmost layer)
    results.sort((a, b) => {
      if (a.inConfirmDialog !== b.inConfirmDialog) return a.inConfirmDialog ? -1 : 1;
      if (a.isNativeButton !== b.isNativeButton) return a.isNativeButton ? -1 : 1;
      return 0;
    });
    return results;
  }

  function isMoreButton(btn) {
    if (!isRendered(btn, true)) return false;
    if (btn.dataset.instacleanSkipped === '1') return false;
    const br = btn.getBoundingClientRect();
    if (br.top < 70 || br.bottom > window.innerHeight - 40) return false;
    if (br.width < 14 || br.width > 54 || br.height < 14 || br.height > 54) return false;

    const label = (btn.getAttribute('aria-label') || '').toLowerCase();
    if (label.includes('more') || label.includes('option') || label.includes('menu') || label.includes('action')) {
      return true;
    }
    const svg = btn.querySelector('svg');
    if (svg) {
      const sl = (svg.getAttribute('aria-label') || '').toLowerCase();
      const title = (svg.querySelector('title')?.textContent || '').toLowerCase();
      if (sl.includes('more') || sl.includes('option') || title.includes('more') || title.includes('option')) {
        return true;
      }
      if (svg.querySelectorAll('circle').length === 3) return true;
    }
    return false;
  }

  async function completeUnsendFlow(grid) {
    // Check if confirmation modal (with Cancel + Unsend) is ALREADY open
    const preButtons = findAllUnsendButtons(grid, null);
    const preConfirm = preButtons.find((x) => x.inConfirmDialog);
    if (preConfirm) {
      await clickModalButtonReliably(preConfirm.btn, preConfirm.dlg);
      await waitFor(() => (!preConfirm.btn.isConnected ? true : null), 2500, 150);
      await sleep(500);
      return { unsent: true, step: 'clicked-open-confirm' };
    }

    // Step 2: Click "Unsend" in the popup menu
    const menuMatch = await waitFor(() => {
      const list = findAllUnsendButtons(grid, null);
      return list.length > 0 ? list[list.length - 1] : null;
    }, 1800, 120);

    if (!menuMatch) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(150);
      return { unsent: false, step: 'no-unsend-in-menu' };
    }

    clickClean(menuMatch.btn);
    await sleep(350);

    // Step 3: Wait for the NEW 3rd "Unsend" button in the confirmation modal (distinct from menuMatch.btn)
    const confirmMatch = await waitFor(() => {
      const list = findAllUnsendButtons(grid, menuMatch.btn);
      return list.length > 0 ? list[0] : null;
    }, 3000, 150);

    if (confirmMatch) {
      await clickModalButtonReliably(confirmMatch.btn, confirmMatch.dlg);
      await waitFor(() => (!confirmMatch.btn.isConnected ? true : null), 3000, 150);
      await sleep(500);
      return { unsent: true, step: 'clicked-menu-and-confirm' };
    }

    // No confirmation modal appeared (either instant unsend or modal didn't open)
    await sleep(600);
    return { unsent: true, step: 'clicked-menu-instant' };
  }

  const { grid, scroller, gridCount } = findChatContainer();
  const gridRect = grid.getBoundingClientRect();

  // 0. If an Unsend menu or confirmation modal is ALREADY open, finish it immediately
  if (findAllUnsendButtons(grid, null).length > 0) {
    const res = await completeUnsendFlow(grid);
    if (res.unsent) return { ok: true, unsent: 1, scrolled: false, done: false, debug: res.step };
  }

  // 1. Direct scan for 3-dot buttons already in chat DOM (sorted bottom-right first, never skipping Reels!)
  let directMoreBtns = [...grid.querySelectorAll('[role="button"], button')].filter((btn) => {
    if (!isMoreButton(btn)) return false;
    if (cleanKeyword) {
      const row = btn.closest('[role="row"]');
      if (row && !(row.innerText || '').toLowerCase().includes(cleanKeyword)) return false;
    }
    return true;
  });
  // Sort: newest (bottom) first, and right-side (your messages) before left-side
  directMoreBtns.sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    if (Math.abs(rb.top - ra.top) > 20) return rb.top - ra.top;
    return rb.left - ra.left;
  });

  for (const moreBtn of directMoreBtns) {
    const row = moreBtn.closest('[role="row"]');
    if (row) {
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
      await sleep(160);
      hoverEl(row);
    }
    clickClean(moreBtn);
    const res = await completeUnsendFlow(grid);
    if (res.unsent) {
      // Do NOT scroll yet — keep unsending all remaining visible messages on this screen first
      await sleep(350);
      return { ok: true, unsent: 1, scrolled: false, done: false, debug: `direct:${res.step}` };
    }
    moreBtn.dataset.instacleanSkipped = '1';
    if (row) row.dataset.instacleanChecked = '1';
  }

  // 2. Hover fallback on rows for lazy-mounted 3-dot buttons
  const rows = [...grid.querySelectorAll('[role="row"]')].filter((r) => {
    if (!isRendered(r, true)) return false;
    if (r.dataset.instacleanChecked === '1') return false;
    const rect = r.getBoundingClientRect();
    if (rect.height < 16 || rect.bottom < 70) return false;
    if (cleanKeyword && !(r.innerText || '').toLowerCase().includes(cleanKeyword)) return false;
    return true;
  });
  rows.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);

  for (const row of rows) {
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    await sleep(200);
    hoverEl(row);
    const cell = row.querySelector('[role="gridcell"]');
    if (cell) hoverEl(cell);
    const inner = row.querySelectorAll('[role="presentation"], [dir="auto"], img, video, a');
    for (let i = 0; i < Math.min(3, inner.length); i += 1) hoverEl(inner[i]);

    const moreBtn = await waitFor(() => {
      const btns = [...row.querySelectorAll('[role="button"], button')];
      return btns.find(isMoreButton) || null;
    }, 900, 120);

    if (!moreBtn) {
      row.dataset.instacleanChecked = '1';
      continue;
    }

    clickClean(moreBtn);
    const res = await completeUnsendFlow(grid);
    if (res.unsent) {
      await sleep(350);
      return { ok: true, unsent: 1, scrolled: false, done: false, debug: `hover:${res.step}` };
    }
    moreBtn.dataset.instacleanSkipped = '1';
    row.dataset.instacleanChecked = '1';
  }

  // 3. Direction-proof gentle upward scroll past call logs & other-user messages
  const moved = await scrollUpTowardOlderMessages(grid, scroller, 220);
  return {
    ok: true,
    unsent: 0,
    scrolled: moved,
    stalled: !moved,
    done: false,
    note: !moved
      ? `Waiting for older messages to load (grids=${gridCount}, rows=${rows.length}, moreBtns=${directMoreBtns.length}, scrollerH=${scroller.scrollHeight}/${scroller.clientHeight}).`
      : ''
  };
}

// =========================================================================
// Injected strictly into https://www.instagram.com/direct/t/*
// Deletes the currently open DM thread via Details (i) -> Delete chat -> Delete
// =========================================================================
async function runDirectDeleteChatOnPage() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (!window.location.href.startsWith('https://www.instagram.com/direct/t/')) {
    return { ok: false, error: 'Open the specific Instagram DM chat you want to delete first (instagram.com/direct/t/...).' };
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function clickEl(el) {
    const target = el.closest('button, [role="button"], [tabindex="0"]') || el;
    target.click();
  }

  async function waitFor(fn, timeoutMs = 4000, intervalMs = 200) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const v = fn();
      if (v) return v;
      await sleep(intervalMs);
    }
    return fn();
  }

  function findBtnByText(regex, root = document) {
    const nodes = root.querySelectorAll('button, [role="button"], span, div');
    for (const el of nodes) {
      if (!isVisible(el) || el.children.length > 1) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 28) continue;
      if (regex.test(txt)) {
        const clickable = el.closest('button, [role="button"], [tabindex="0"]') || el;
        if (isVisible(clickable)) return clickable;
      }
    }
    return null;
  }

  // Open Conversation Information (i) drawer if "Delete chat" isn't already visible
  let deleteChatBtn = findBtnByText(/^delete chat$/i);
  if (!deleteChatBtn) {
    const infoBtn = document.querySelector(
      '[aria-label="Conversation information"], [aria-label*="Conversation info" i], [aria-label*="Details" i], svg[aria-label*="information" i]'
    );
    if (infoBtn && isVisible(infoBtn)) {
      clickEl(infoBtn);
      deleteChatBtn = await waitFor(() => findBtnByText(/^delete chat$/i), 3500, 200);
    }
  }

  if (!deleteChatBtn) {
    return { ok: false, error: 'Could not find "Delete chat" button. Open the chat details (i) icon in Instagram Direct.' };
  }
  clickEl(deleteChatBtn);

  const confirmBtn = await waitFor(() => {
    const dialogs = document.querySelectorAll('[role="dialog"]');
    for (const dlg of dialogs) {
      if (!isVisible(dlg)) continue;
      const btn = findBtnByText(/^delete$/i, dlg);
      if (btn) return btn;
    }
    return null;
  }, 4000, 200);

  if (!confirmBtn) {
    return { ok: false, error: 'Clicked "Delete chat", but confirmation modal did not appear.' };
  }
  clickEl(confirmBtn);
  await sleep(1200);
  return { ok: true };
}

// =========================================================================
// Injected strictly into https://www.instagram.com/direct/t/*
// Reads currently loaded messages for local export
// =========================================================================

function inspectDirectChatDomOnPage() {
  if (!window.location.href.startsWith('https://www.instagram.com/direct/t/')) {
    return { ok: false, error: 'Open a specific DM chat (instagram.com/direct/t/...) first.' };
  }
  const grids = document.querySelectorAll('[role="grid"]').length;
  const rows = document.querySelectorAll('[role="row"]').length;
  const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].map((d) => {
    const btns = [...d.querySelectorAll('button, [role="button"], [role="menuitem"]')]
      .map((b) => (b.textContent || '').trim().slice(0, 20))
      .filter(Boolean);
    return { role: d.getAttribute('role'), buttons: btns.slice(0, 6) };
  });
  const moreBtns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => {
    const l = (b.getAttribute('aria-label') || '').toLowerCase();
    const c = b.querySelectorAll('svg circle').length;
    return l.includes('more') || l.includes('option') || c === 3;
  }).length;
  return { ok: true, grids, rows, moreBtns, dialogs };
}

function scrapeDirectChatOnPage() {
  if (!window.location.href.startsWith('https://www.instagram.com/direct/t/')) {
    return { ok: false, error: 'Open a specific Instagram DM chat first (instagram.com/direct/t/...).' };
  }
  const threadId = (window.location.pathname.match(/\/direct\/t\/(\d+)/) || [])[1] || 'direct_chat';
  const header = document.querySelector('a[href^="/"] span, h2, h1');
  const title = header && header.textContent ? header.textContent.trim().slice(0, 64) : `Chat_${threadId}`;
  const grid = document.querySelector('[role="grid"]') || document.body;
  const gridRect = grid.getBoundingClientRect();
  const centerX = gridRect.left + gridRect.width * 0.48;

  const items = [];
  const rows = grid.querySelectorAll('[role="row"]');
  let idx = 0;
  for (const row of rows) {
    const txt = (row.innerText || '').trim();
    if (!txt) continue;
    const rect = row.getBoundingClientRect();
    const isMine = rect.left + rect.width / 2 >= centerX;
    idx += 1;
    items.push({
      item_id: `${threadId}_${idx}`,
      timestamp: Date.now() * 1000,
      user_id: isMine ? 'me' : 'other',
      item_type: 'text',
      text: txt
    });
  }
  return { ok: true, threadId, label: title, items: items.reverse() };
}

chrome.runtime.onInstalled.addListener(() => {
  initSessionSecurity(true);
});

chrome.runtime.onStartup.addListener(() => {
  initSessionSecurity(true);
});

initSessionSecurity(false);

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (inMemoryLocked) return;
    if (typeof details.tabId !== 'number' || details.tabId < 0) return;
    if (!details.initiator || !ALLOWED_INITIATORS.has(details.initiator)) {
      return;
    }
    if (!Array.isArray(details.requestHeaders)) return;

    let csrf = '';
    let appId = '';
    let claim = '';
    let userId = '';

    for (const header of details.requestHeaders) {
      if (!header.name) continue;
      const lower = header.name.toLowerCase();
      const val = header.value ? header.value.trim() : '';
      if (lower === 'x-csrftoken' && isValidAsciiToken(val, 16, 128)) {
        csrf = val;
      } else if (lower === 'x-ig-app-id' && /^\d{6,24}$/.test(val)) {
        appId = val;
      } else if (lower === 'x-ig-www-claim' && isValidAsciiToken(val, 1, 256)) {
        claim = val;
      } else if (lower === 'cookie') {
        const cookieCsrf = parseCookieValue(val, 'csrftoken');
        const cookieUid = parseCookieValue(val, 'ds_user_id');
        if (!csrf && isValidAsciiToken(cookieCsrf, 16, 128)) csrf = cookieCsrf;
        if (/^\d{1,30}$/.test(cookieUid)) userId = cookieUid;
      }
    }

    const toStore = {};
    if (csrf) toStore[CSRF_STORAGE_KEY] = csrf;
    if (appId) toStore[APP_ID_STORAGE_KEY] = appId;
    if (claim) toStore[CLAIM_STORAGE_KEY] = claim;
    if (userId) toStore[USER_ID_STORAGE_KEY] = userId;
    if (Object.keys(toStore).length === 0) return;

    const genAtCapture = lockGeneration;
    chrome.storage.session
      .get(LOCKED_STORAGE_KEY)
      .then((res) => {
        if (inMemoryLocked || genAtCapture !== lockGeneration) return;
        if (!res || res[LOCKED_STORAGE_KEY] !== false) return;
        return chrome.storage.session.set(toStore);
      })
      .catch(() => {});
  },
  IG_API_FILTER,
  ['requestHeaders', 'extraHeaders']
);

chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    const res = await chrome.storage.session.get(APP_TAB_ID_KEY);
    if (res && res[APP_TAB_ID_KEY] === tabId) {
      lockGeneration += 1;
      inMemoryLocked = true;
      await chrome.storage.session.set({ [LOCKED_STORAGE_KEY]: true });
      await chrome.storage.session.remove([
        CSRF_STORAGE_KEY,
        APP_ID_STORAGE_KEY,
        CLAIM_STORAGE_KEY,
        USER_ID_STORAGE_KEY,
        APP_TAB_ID_KEY
      ]);
    }
  } catch {
    void 0;
  }
});

chrome.action.onClicked.addListener(async () => {
  const appUrl = chrome.runtime.getURL('app.html');
  try {
    const existingTabs = await chrome.tabs.query({ url: appUrl });
    if (existingTabs.length > 0 && existingTabs[0].id !== undefined) {
      await chrome.storage.session.set({ [APP_TAB_ID_KEY]: existingTabs[0].id });
      await chrome.tabs.update(existingTabs[0].id, { active: true });
      if (existingTabs[0].windowId !== undefined) {
        await chrome.windows.update(existingTabs[0].windowId, { focused: true }).catch(() => {});
      }
      return;
    }
  } catch {
    void 0;
  }
  const tab = await chrome.tabs.create({ url: appUrl });
  if (tab && tab.id !== undefined) {
    await chrome.storage.session.set({ [APP_TAB_ID_KEY]: tab.id }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const expectedUrl = chrome.runtime.getURL('app.html');
  if (!sender || sender.id !== chrome.runtime.id || !sender.url || !sender.url.startsWith(expectedUrl)) {
    sendResponse({ ok: false, error: 'Unauthorized sender' });
    return false;
  }

  if (!message || typeof message.type !== 'string') {
    sendResponse({ ok: false, error: 'Invalid message' });
    return false;
  }

  if (message.type === 'GET_SESSION') {
    const unlock = Boolean(message.unlock);
    (async () => {
      if (sender.tab && sender.tab.id !== undefined) {
        await chrome.storage.session.set({ [APP_TAB_ID_KEY]: sender.tab.id }).catch(() => {});
      }
      if (unlock) {
        inMemoryLocked = false;
        await chrome.storage.session.set({ [LOCKED_STORAGE_KEY]: false });
      }
      let res = await chrome.storage.session.get([
        CSRF_STORAGE_KEY,
        APP_ID_STORAGE_KEY,
        CLAIM_STORAGE_KEY,
        USER_ID_STORAGE_KEY,
        LOCKED_STORAGE_KEY
      ]);
      const locked = res[LOCKED_STORAGE_KEY] !== false;
      inMemoryLocked = locked;
      if (locked) {
        sendResponse({ ok: true, csrfToken: null, appId: null, wwwClaim: null, userId: null, locked: true });
        return;
      }
      if (!res[CSRF_STORAGE_KEY] && unlock) {
        await detectSessionFromOpenIgTab();
        res = await chrome.storage.session.get([
          CSRF_STORAGE_KEY,
          APP_ID_STORAGE_KEY,
          CLAIM_STORAGE_KEY,
          USER_ID_STORAGE_KEY
        ]);
      }
      sendResponse({
        ok: true,
        csrfToken: res[CSRF_STORAGE_KEY] || null,
        appId: res[APP_ID_STORAGE_KEY] || '936619743392459',
        wwwClaim: res[CLAIM_STORAGE_KEY] || '0',
        userId: res[USER_ID_STORAGE_KEY] || null,
        locked: false
      });
    })().catch((err) => {
      sendResponse({ ok: false, error: String(err) });
    });
    return true;
  }

  if (message.type === 'CLEAR_SESSION') {
    const lock = message.lock !== false;
    (async () => {
      lockGeneration += 1;
      if (lock) {
        inMemoryLocked = true;
        await chrome.storage.session.set({ [LOCKED_STORAGE_KEY]: true });
      }
      await chrome.storage.session.remove([
        CSRF_STORAGE_KEY,
        APP_ID_STORAGE_KEY,
        CLAIM_STORAGE_KEY,
        USER_ID_STORAGE_KEY
      ]);
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'RELOAD_IG_TAB') {
    (async () => {
      inMemoryLocked = false;
      await chrome.storage.session.set({ [LOCKED_STORAGE_KEY]: false });
      const igTabs = await chrome.tabs.query({
        url: ['https://www.instagram.com/*']
      });
      if (igTabs.length > 0 && igTabs[0].id !== undefined) {
        await chrome.tabs.reload(igTabs[0].id);
        sendResponse({ ok: true, action: 'reloaded' });
      } else {
        await chrome.tabs.create({ url: 'https://www.instagram.com/', active: false });
        sendResponse({ ok: true, action: 'opened' });
      }
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'OPEN_ACTIVITY_PAGE') {
    const mode = message.mode === 'comments' ? 'comments' : 'likes';
    ensureActivityTab(mode, true)
      .then(() => sendResponse({ ok: true, url: ACTIVITY_URLS[mode] }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'RUN_ACTIVITY_BATCH') {
    const mode = message.mode === 'comments' ? 'comments' : 'likes';
    const batchSize = Math.max(1, Math.min(25, Math.trunc(Number(message.batchSize) || 10)));
    (async () => {
      const tab = await ensureActivityTab(mode, true);
      const expectedPrefix = ACTIVITY_URLS[mode].replace(/\/$/, '');
      if (!tab || tab.id === undefined || !tab.url || !tab.url.startsWith(expectedPrefix)) {
        sendResponse({
          ok: false,
          error: `Please make sure you are logged into Instagram and the ${mode} Your Activity page loaded.`
        });
        return;
      }
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: runActivityBatchOnPage,
        args: [mode, batchSize]
      });
      const res = results && results[0] && results[0].result
        ? results[0].result
        : { ok: false, error: 'No response from Instagram Your Activity page.' };
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'OPEN_DIRECT_INBOX') {
    openOrFocusDirectInbox()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'RUN_DIRECT_UNSEND_STEP') {
    const keyword = typeof message.keyword === 'string' ? message.keyword.slice(0, 120) : '';
    (async () => {
      const tab = await findOpenDirectThreadTab(true);
      if (!tab || tab.id === undefined || !tab.url || !tab.url.startsWith('https://www.instagram.com/direct/t/')) {
        sendResponse({
          ok: false,
          error: 'No open DM chat found. Click "Open Instagram DMs" and click any conversation first (URL must be instagram.com/direct/t/...).'
        });
        return;
      }
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: runDirectUnsendStepOnPage,
        args: [keyword]
      });
      const res = results && results[0] && results[0].result
        ? results[0].result
        : { ok: false, error: 'No response from Instagram Direct tab.' };
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'RUN_DIRECT_DELETE_CHAT') {
    (async () => {
      const tab = await findOpenDirectThreadTab(true);
      if (!tab || tab.id === undefined || !tab.url || !tab.url.startsWith('https://www.instagram.com/direct/t/')) {
        sendResponse({
          ok: false,
          error: 'No open DM chat found. Click "Open Instagram DMs" and open the conversation you want to delete first.'
        });
        return;
      }
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: runDirectDeleteChatOnPage
      });
      const res = results && results[0] && results[0].result
        ? results[0].result
        : { ok: false, error: 'No response from Instagram Direct tab.' };
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'SCRAPE_DIRECT_CHAT') {
    (async () => {
      const tab = await findOpenDirectThreadTab(true);
      if (!tab || tab.id === undefined || !tab.url || !tab.url.startsWith('https://www.instagram.com/direct/t/')) {
        sendResponse({
          ok: false,
          error: 'No open DM chat found. Open a conversation on instagram.com/direct/inbox/ first.'
        });
        return;
      }
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: scrapeDirectChatOnPage
      });
      const res = results && results[0] && results[0].result
        ? results[0].result
        : { ok: false, error: 'No response from Instagram Direct tab.' };
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'INSPECT_DIRECT_CHAT') {
    (async () => {
      const tab = await findOpenDirectThreadTab(true);
      if (!tab || tab.id === undefined || !tab.url || !tab.url.startsWith('https://www.instagram.com/direct/t/')) {
        sendResponse({ ok: false, error: 'No open instagram.com/direct/t/... chat tab found.' });
        return;
      }
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: inspectDirectChatDomOnPage
      });
      sendResponse((results && results[0] && results[0].result) || { ok: false, error: 'No inspect result.' });
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  sendResponse({ ok: false, error: 'Unknown message type' });
  return false;
});
