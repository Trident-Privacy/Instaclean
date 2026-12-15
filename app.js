(() => {
  const MAX_LOG_LINES = 250;
  const MAX_CONSECUTIVE_ERRORS = 5;

  const state = {
    api: null,
    runner: new TaskRunner(),
    user: null,
    connecting: false,
    peopleMode: 'following',
    following: [],
    followingNextMaxId: null,
    followers: [],
    followersNextMaxId: null,
    selectedPeopleIds: new Set(),
    confirmResolve: null
  };

  const $ = (id) => document.getElementById(id);

  function addLog(message, level = 'info') {
    const box = $('logBox');
    if (!box) return;
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    const line = document.createElement('div');
    line.className = `log-line log-${level}`;
    line.textContent = `[${ts}] ${message}`;
    box.appendChild(line);
    while (box.childElementCount > MAX_LOG_LINES) {
      box.removeChild(box.firstElementChild);
    }
    box.scrollTop = box.scrollHeight;
  }

  function setAuthStatus(text, kind = '') {
    const el = $('authStatus');
    el.textContent = text;
    el.className = kind ? `notice ${kind}` : 'notice';
  }

  function setAuthButtonsDisabled(disabled) {
    $('detectSessionBtn').disabled = disabled;
    $('reloadIgBtn').disabled = disabled;
    $('openActivityOnlyBtn').disabled = disabled;
  }

  function sendRuntimeMessage(payload) {
    return new Promise((resolve) => {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
        resolve({ ok: false, error: 'Extension runtime unavailable.' });
        return;
      }
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: 'No response from background.' });
      });
    });
  }

  function showConfirm(title, bodyText) {
    if (state.confirmResolve) return Promise.resolve(false);
    return new Promise((resolve) => {
      state.confirmResolve = resolve;
      $('confirmTitle').textContent = title;
      $('confirmBody').textContent = bodyText;
      $('confirmModal').classList.remove('hidden');
      $('confirmCancelBtn').focus();
    });
  }

  function closeConfirm(result) {
    $('confirmModal').classList.add('hidden');
    if (state.confirmResolve) {
      const fn = state.confirmResolve;
      state.confirmResolve = null;
      fn(result);
    }
  }

  function showProgress(title, max) {
    $('progressBarBox').classList.remove('hidden');
    $('progressTitle').textContent = title;
    const bar = $('progressBar');
    if (max > 0) {
      bar.max = max;
      bar.value = 0;
    } else {
      bar.removeAttribute('value');
      bar.max = 100;
    }
    $('progressStats').textContent = max > 0 ? `0 / ${max}` : 'Working...';
    $('progressDetail').textContent = '';
    $('pauseBtn').classList.remove('hidden');
    $('resumeBtn').classList.add('hidden');
    setInteractiveControlsDisabled(true);
  }

  function updateProgress(done, total, detailText = '') {
    const bar = $('progressBar');
    if (total > 0) {
      bar.max = total;
      bar.value = Math.min(done, total);
      $('progressStats').textContent = `${done} / ${total}`;
    } else {
      $('progressStats').textContent = `${done} processed`;
    }
    if (detailText !== undefined && !state.runner.paused) {
      $('progressDetail').textContent = detailText;
    }
  }

  function hideProgress() {
    $('progressBarBox').classList.add('hidden');
    setInteractiveControlsDisabled(false);
    updateSelectionCounters();
  }

  function setInteractiveControlsDisabled(disabled) {
    $('startLikesBtn').disabled = disabled;
    $('startCommentsBtn').disabled = disabled;
    $('startUnsendBtn').disabled = disabled;
    $('deleteOpenChatBtn').disabled = disabled;
    $('removePeopleBtn').disabled = disabled || state.selectedPeopleIds.size === 0;
    $('startExportBtn').disabled = disabled;
    $('refreshPeopleBtn').disabled = disabled;
    $('loadMorePeopleBtn').disabled = disabled;
    document.querySelectorAll('#peopleList input[type="checkbox"]').forEach((cb) => {
      cb.disabled = disabled;
    });
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab').forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    });
  }

  function isSecurityStopError(err) {
    if (!err) return false;
    return (
      err.status === 401 ||
      err.code === 'challenge_required' ||
      err.code === 'checkpoint_required' ||
      err.code === 'feedback_required' ||
      err.code === 'login_required'
    );
  }

  async function disconnectAndLock(statusMsg = 'Session cleared from RAM and capture locked.') {
    closeConfirm(false);
    if (state.runner.running) {
      state.runner.stop();
      hideProgress();
    }
    await sendRuntimeMessage({ type: 'CLEAR_SESSION', lock: true });
    state.api = null;
    state.user = null;
    state.following = [];
    state.followingNextMaxId = null;
    state.followers = [];
    state.followersNextMaxId = null;
    state.selectedPeopleIds.clear();
    $('peopleList').innerHTML = '';
    $('logBox').innerHTML = '';

    $('userBadge').classList.add('hidden');
    $('lockBtn').classList.add('hidden');
    $('appView').classList.add('hidden');
    $('authView').classList.remove('hidden');
    setAuthStatus(statusMsg, 'ok');
  }

  async function connectWithSession(session) {
    if (state.connecting) return;
    state.connecting = true;
    setAuthButtonsDisabled(true);
    setAuthStatus('Verifying active Instagram session...');

    const api = new InstagramAPI({
      csrfToken: session.csrfToken,
      appId: session.appId,
      wwwClaim: session.wwwClaim,
      onRateLimit: (waitMs) => {
        if (!state.runner.paused) {
          $('progressDetail').textContent = `Rate limited — waiting ${(waitMs / 1000).toFixed(1)}s...`;
        }
      },
      onLog: (msg, level) => addLog(msg, level)
    });

    try {
      let user = null;
      try {
        const res = await api.getCurrentUser();
        user = res && res.user ? res.user : null;
      } catch {
        if (session.userId) {
          try {
            const info = await api.getUserInfo(session.userId);
            user = info && info.user ? info.user : null;
          } catch {
            user = null;
          }
        }
      }
      const uid = (user && (user.pk || user.id)) ? String(user.pk || user.id) : (session.userId || '');
      if (!uid) {
        throw new Error('Could not determine logged-in Instagram user ID. Make sure you are logged into www.instagram.com.');
      }
      state.api = api;
      state.user = {
        id: uid,
        username: (user && user.username) || uid,
        full_name: (user && user.full_name) || ''
      };

      $('userLabel').textContent = `@${state.user.username}`;
      $('userBadge').classList.remove('hidden');
      $('lockBtn').classList.remove('hidden');
      $('authView').classList.add('hidden');
      $('appView').classList.remove('hidden');

      addLog(`Connected as @${state.user.username} (${state.user.id}).`, 'ok');
      await loadPeople(false);
    } catch (err) {
      setAuthStatus(`Could not connect: ${err.message || err}. You can still use "Open Likes, Comments & DM Tools".`, 'error');
    } finally {
      state.connecting = false;
      setAuthButtonsDisabled(false);
    }
  }

  async function tryDetectSession(unlock = false) {
    if (state.connecting) return;
    setAuthStatus('Checking RAM for active Instagram session...');
    const res = await sendRuntimeMessage({ type: 'GET_SESSION', unlock });
    if (res.ok && res.csrfToken) {
      await connectWithSession(res);
      return;
    }
    if (res.ok && res.locked) {
      setAuthStatus('Open instagram.com (logged in), then click "Open Likes, Comments & DM Tools" or "Detect Session (Unfollow)".');
      return;
    }
    setAuthStatus('No Instagram session detected yet. Open instagram.com in a tab, or click "Open Likes, Comments & DM Tools" directly.');
  }

  async function runYourActivityCleanup(mode) {
    if (state.runner.running) return;
    const isComments = mode === 'comments';
    const label = isComments ? 'Comments' : 'Likes';
    const verb = isComments ? 'delete' : 'unlike';
    const batchSize = Math.max(1, Math.min(25, Number($(isComments ? 'commentsBatchSize' : 'likesBatchSize').value) || 10));
    const maxBatches = Math.max(0, Math.min(500, Number($(isComments ? 'commentsMaxBatches' : 'likesMaxBatches').value) || 0));
    const delayMs = Math.max(2000, Number($(isComments ? 'commentsDelay' : 'likesDelay').value) || 4000);

    const ok = await showConfirm(
      `${isComments ? 'Delete' : 'Unlike'} ${label} via Your Activity?`,
      `This will open instagram.com/your_activity/interactions/${mode}/, click Select, and ${verb} up to ${batchSize} item(s) per batch (${maxBatches === 0 ? 'until empty' : `max ${maxBatches} batches`}).`
    );
    if (!ok || state.runner.running) return;

    state.runner.start();
    const runId = state.runner.runId;
    showProgress(`${isComments ? 'Deleting Comments' : 'Removing Likes'} (Your Activity)...`, maxBatches);
    addLog(`Starting Your Activity ${label.toLowerCase()} cleanup (batch=${batchSize}, delay~${delayMs}ms)...`, 'info');

    let batchesDone = 0;
    let totalRemoved = 0;

    try {
      while (maxBatches === 0 || batchesDone < maxBatches) {
        await state.runner.waitIfPaused();
        updateProgress(batchesDone, maxBatches, `Running batch ${batchesDone + 1}... (${totalRemoved} removed so far)`);

        const res = await sendRuntimeMessage({
          type: 'RUN_ACTIVITY_BATCH',
          mode,
          batchSize
        });

        if (state.runner.signal && state.runner.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        if (!res || !res.ok) {
          addLog(`Stopped: ${(res && res.error) || 'Unknown error on Your Activity page.'}`, 'err');
          if (res && res.rateLimited) {
            addLog('Instagram rate limit or warning detected — stopped automatically.', 'warn');
          }
          break;
        }

        if (res.note) addLog(res.note, 'warn');

        if (res.removed > 0) {
          totalRemoved += res.removed;
          batchesDone += 1;
          addLog(`Batch ${batchesDone}: removed ${res.removed} ${label.toLowerCase()} (total: ${totalRemoved}).`, 'ok');
        }

        updateProgress(batchesDone, maxBatches, `Removed ${totalRemoved} ${label.toLowerCase()}`);

        if (res.done || res.removed === 0) {
          addLog(`Finished: no more selectable ${label.toLowerCase()} found.`, 'ok');
          break;
        }

        if (maxBatches === 0 || batchesDone < maxBatches) {
          await state.runner.waitDelay(delayMs);
        }
      }
      addLog(`Your Activity ${label} summary: ${totalRemoved} removed across ${batchesDone} batch(es).`, 'ok');
    } catch (err) {
      if (err && err.name === 'AbortError') {
        addLog(`Stopped by user after removing ${totalRemoved} ${label.toLowerCase()}.`, 'warn');
      } else {
        addLog(`Unexpected error: ${err.message || err}`, 'err');
      }
    } finally {
      state.runner.finish(runId);
      hideProgress();
    }
  }

  async function runDirectUnsend() {
    if (state.runner.running) return;
    const keyword = $('unsendKeyword').value.trim();
    const maxMessages = Math.max(0, Math.min(5000, Math.trunc(Number($('unsendMaxMessages').value) || 0)));
    const delayMs = Math.max(1000, Number($('unsendDelay').value) || 1800);

    const ok = await showConfirm(
      'Unsend your messages in the open DM chat?',
      `This will switch to your open instagram.com/direct/t/... tab and unsend ${maxMessages === 0 ? 'all' : `up to ${maxMessages}`} of your own sent messages${keyword ? ` containing "${keyword}"` : ''}.`
    );
    if (!ok || state.runner.running) return;

    state.runner.start();
    const runId = state.runner.runId;
    showProgress('Unsending DM Messages...', maxMessages);
    addLog(`Starting native Direct unsend (${maxMessages === 0 ? 'all' : `max ${maxMessages}`}, delay~${delayMs}ms)...`, 'info');

    let unsent = 0;
    let emptyScrolls = 0;
    let stalledCount = 0;

    try {
      while (maxMessages === 0 || unsent < maxMessages) {
        await state.runner.waitIfPaused();
        updateProgress(unsent, maxMessages, `Unsent ${unsent} message(s)...`);

        const res = await sendRuntimeMessage({
          type: 'RUN_DIRECT_UNSEND_STEP',
          keyword
        });

        if (state.runner.signal && state.runner.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        if (!res || !res.ok) {
          addLog(`Stopped: ${(res && res.error) || 'Could not unsend message.'}`, 'err');
          break;
        }

        if (res.unsent > 0) {
          unsent += res.unsent;
          emptyScrolls = 0;
          stalledCount = 0;
          updateProgress(unsent, maxMessages, `Unsent ${unsent} message(s)`);
          if (unsent % 5 === 0 || unsent === 1) {
            addLog(`Unsent ${unsent} message(s)${res.debug ? ` [${res.debug}]` : ''}...`, 'ok');
          }
          if (maxMessages === 0 || unsent < maxMessages) {
            await state.runner.waitDelay(delayMs);
          }
        } else if (res.scrolled) {
          emptyScrolls += 1;
          stalledCount = 0;
          updateProgress(unsent, maxMessages, `Scrolling up past other messages / call logs (${emptyScrolls})...`);
          if (emptyScrolls >= 120) {
            addLog('Reached 120 consecutive scrolls with no more of your messages.', 'info');
            break;
          }
          await state.runner.waitDelay(650);
        } else if (res.stalled) {
          stalledCount += 1;
          updateProgress(unsent, maxMessages, `Waiting for Instagram to load older history (${stalledCount}/5)...`);
          if (stalledCount >= 5) {
            if (res.note) addLog(res.note, 'info');
            addLog('Reached top of conversation — no more of your messages found.', 'ok');
            break;
          }
          await state.runner.waitDelay(1800);
        } else if (res.done) {
          if (res.note) addLog(res.note, 'info');
          addLog('Reached top of conversation — no more of your messages found.', 'ok');
          break;
        }
      }
      addLog(`Direct unsend complete: ${unsent} message(s) unsent.`, 'ok');
    } catch (err) {
      if (err && err.name === 'AbortError') {
        addLog(`Stopped by user after unsending ${unsent} message(s).`, 'warn');
      } else {
        addLog(`Unsend error: ${err.message || err}`, 'err');
      }
    } finally {
      state.runner.finish(runId);
      hideProgress();
    }
  }

  async function runDeleteOpenChat() {
    if (state.runner.running) return;
    const ok = await showConfirm(
      'Delete the currently open DM chat?',
      'This will open the chat details drawer on your open instagram.com/direct/t/... tab and permanently delete the conversation from your inbox.'
    );
    if (!ok || state.runner.running) return;

    const res = await sendRuntimeMessage({ type: 'RUN_DIRECT_DELETE_CHAT' });
    if (res && res.ok) {
      addLog('Deleted open DM chat thread from your inbox.', 'ok');
    } else {
      addLog(`Could not delete chat: ${(res && res.error) || 'Unknown error.'}`, 'err');
    }
  }

  async function runExportOpenChat() {
    if (state.runner.running) return;
    const format = $('exportFormat').value;
    const res = await sendRuntimeMessage({ type: 'SCRAPE_DIRECT_CHAT' });
    if (!res || !res.ok) {
      addLog(`Export failed: ${(res && res.error) || 'Open a DM chat first.'}`, 'err');
      return;
    }
    if (!Array.isArray(res.items) || res.items.length === 0) {
      addLog('No visible messages found in the open chat to export.', 'warn');
      return;
    }
    const { content, mime, ext } = buildExportContent(res.items, format, {
      label: res.label,
      threadId: res.threadId,
      userMap: { me: 'You', other: res.label || 'Other' }
    });
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `instaclean_${sanitizeFilename(res.label)}_${stamp}.${ext}`;
    triggerLocalDownload(content, mime, filename);
    addLog(`Exported ${res.items.length} message(s) to ${filename}.`, 'ok');
  }

  function getActivePeopleList() {
    return state.peopleMode === 'following' ? state.following : state.followers;
  }

  function getVisiblePeople() {
    const q = $('peopleSearch').value.trim().toLowerCase();
    return getActivePeopleList().filter((u) => {
      if (!q) return true;
      const hay = `${u.username || ''} ${u.full_name || ''} ${u.pk || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function renderPeople() {
    $('countFollowing').textContent = String(state.following.length);
    $('countFollowers').textContent = String(state.followers.length);
    $('removePeopleBtn').textContent =
      state.peopleMode === 'following' ? 'Unfollow Selected' : 'Remove Selected Followers';

    const nextMaxId = state.peopleMode === 'following' ? state.followingNextMaxId : state.followersNextMaxId;
    $('loadMorePeopleBtn').classList.toggle('hidden', !nextMaxId);

    const visible = getVisiblePeople();
    const container = $('peopleList');
    container.innerHTML = '';

    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = state.api
        ? 'No accounts loaded or matching filter. Click "Load List".'
        : 'Click "Lock / Clear Session" → "Detect Session (Unfollow)" while logged into instagram.com to load Following/Followers.';
      container.appendChild(empty);
      updateSelectionCounters();
      return;
    }

    const frag = document.createDocumentFragment();
    for (const u of visible) {
      const id = String(u.pk || u.id || '');
      const row = document.createElement('label');
      row.className = 'item-row';
      row.setAttribute('role', 'listitem');

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.disabled = state.runner.running;
      cb.checked = state.selectedPeopleIds.has(id);
      cb.addEventListener('change', () => {
        if (cb.checked) state.selectedPeopleIds.add(id);
        else state.selectedPeopleIds.delete(id);
        updateSelectionCounters();
      });

      const main = document.createElement('div');
      main.className = 'item-main';

      const name = document.createElement('div');
      name.className = 'item-name';
      name.textContent = u.full_name ? `${u.full_name} (@${u.username})` : `@${u.username || id}`;

      const meta = document.createElement('div');
      meta.className = 'item-meta mono';
      meta.textContent = `ID: ${id}${u.is_private ? ' · Private' : ''}${u.is_verified ? ' · Verified' : ''}`;

      main.appendChild(name);
      main.appendChild(meta);
      row.appendChild(cb);
      row.appendChild(main);
      frag.appendChild(row);
    }
    container.appendChild(frag);
    updateSelectionCounters();
  }

  async function loadPeople(append = false) {
    if (!state.api || !state.user) {
      addLog('Connect with "Detect Session (Unfollow)" first to load Following/Followers.', 'warn');
      return;
    }
    const requestedMode = state.peopleMode;
    try {
      const cursor = append
        ? (requestedMode === 'following' ? state.followingNextMaxId : state.followersNextMaxId)
        : null;
      const res = requestedMode === 'following'
        ? await state.api.getFollowing(state.user.id, cursor, 50)
        : await state.api.getFollowers(state.user.id, cursor, 50);
      const users = Array.isArray(res && res.users) ? res.users : [];
      const nextId = res && res.next_max_id ? String(res.next_max_id) : null;

      if (requestedMode === 'following') {
        state.following = append ? [...state.following, ...users] : users;
        state.followingNextMaxId = nextId;
      } else {
        state.followers = append ? [...state.followers, ...users] : users;
        state.followersNextMaxId = nextId;
      }
      renderPeople();
      addLog(`Loaded ${users.length} ${requestedMode} account(s).`, 'info');
    } catch (err) {
      addLog(`Failed to load ${requestedMode}: ${err.message || err}`, 'err');
    }
  }

  function updateSelectionCounters() {
    const pCount = state.selectedPeopleIds.size;
    $('peopleSelectedCount').textContent = `${pCount} selected`;
    $('removePeopleBtn').disabled = state.runner.running || pCount === 0;
  }

  async function runBulkPeopleRemoval() {
    if (state.runner.running || !state.api) return;
    const isFollowing = state.peopleMode === 'following';
    const list = getActivePeopleList();
    const targets = list.filter((u) => state.selectedPeopleIds.has(String(u.pk || u.id || '')));
    if (targets.length === 0) return;

    const verb = isFollowing ? 'Unfollow' : 'Remove follower';
    const ok = await showConfirm(
      `${verb} ${targets.length} account(s)?`,
      `This will ${isFollowing ? 'unfollow' : 'remove'} ${targets.length} selected account(s) on Instagram.`
    );
    if (!ok || !state.api || state.runner.running) return;

    const delayMs = Math.max(1500, Number($('peopleDelay').value) || 2500);
    const signal = state.runner.start();
    const runId = state.runner.runId;
    showProgress(`${verb}...`, targets.length);

    let done = 0;
    let succeeded = 0;
    let failed = 0;
    let consecutiveErrors = 0;

    try {
      for (const u of targets) {
        await state.runner.waitIfPaused();
        const uid = String(u.pk || u.id);
        updateProgress(done, targets.length, `${verb}: @${u.username || uid}...`);
        try {
          if (isFollowing) {
            await state.api.unfollowUser(uid, signal);
            state.following = state.following.filter((x) => String(x.pk || x.id) !== uid);
          } else {
            await state.api.removeFollower(uid, signal);
            state.followers = state.followers.filter((x) => String(x.pk || x.id) !== uid);
          }
          state.selectedPeopleIds.delete(uid);
          succeeded += 1;
          consecutiveErrors = 0;
          addLog(`${verb} succeeded: @${u.username || uid}`, 'ok');
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          failed += 1;
          consecutiveErrors += 1;
          addLog(`Failed for @${u.username || uid}: ${err.message || err}`, 'err');
          if (isSecurityStopError(err)) {
            addLog('Stopped automatically to protect your Instagram account.', 'warn');
            break;
          }
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            state.runner.pause();
            $('pauseBtn').classList.add('hidden');
            $('resumeBtn').classList.remove('hidden');
            $('progressDetail').textContent = 'Paused after consecutive errors. Click Resume or Stop.';
            consecutiveErrors = 0;
            await state.runner.waitIfPaused();
          }
        }
        done += 1;
        updateProgress(done, targets.length, `Done ${succeeded}, failed ${failed}`);
        if (done < targets.length) await state.runner.waitDelay(delayMs);
      }
      addLog(`Finished: ${succeeded} updated, ${failed} failed.`, 'ok');
    } catch (err) {
      if (err && err.name === 'AbortError') {
        addLog(`Stopped by user (${succeeded} updated, ${failed} failed).`, 'warn');
      } else {
        addLog(`Unexpected error: ${err.message || err}`, 'err');
      }
    } finally {
      state.runner.finish(runId);
      renderPeople();
      hideProgress();
    }
  }

  function initEventListeners() {
    $('openActivityOnlyBtn').addEventListener('click', () => {
      $('userLabel').textContent = 'Native UI Mode';
      $('userBadge').classList.remove('hidden');
      $('lockBtn').classList.remove('hidden');
      $('authView').classList.add('hidden');
      $('appView').classList.remove('hidden');
      switchTab('likes');
      addLog('Ready: Likes, Comments, Unsend DMs, Delete Chat, and Export DMs are active.', 'ok');
    });
    $('detectSessionBtn').addEventListener('click', () => tryDetectSession(true));
    $('reloadIgBtn').addEventListener('click', async () => {
      setAuthStatus('Opening / refreshing instagram.com tab...');
      const res = await sendRuntimeMessage({ type: 'RELOAD_IG_TAB' });
      if (res.ok) {
        setAuthStatus('Instagram tab refreshed. Click "Open Likes, Comments & DM Tools" or "Detect Session (Unfollow)".', 'ok');
      } else {
        setAuthStatus(`Could not open Instagram tab: ${res.error}`, 'error');
      }
    });
    $('lockBtn').addEventListener('click', () => disconnectAndLock());

    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $('pauseBtn').addEventListener('click', () => {
      state.runner.pause();
      $('pauseBtn').classList.add('hidden');
      $('resumeBtn').classList.remove('hidden');
      $('progressDetail').textContent = 'Paused by user.';
      addLog('Operation paused.', 'warn');
    });
    $('resumeBtn').addEventListener('click', () => {
      state.runner.resume();
      $('resumeBtn').classList.add('hidden');
      $('pauseBtn').classList.remove('hidden');
      $('progressDetail').textContent = 'Resuming...';
      addLog('Operation resumed.', 'info');
    });
    $('stopBtn').addEventListener('click', () => {
      state.runner.stop();
      addLog('Stopping operation...', 'warn');
    });

    $('openLikesPageBtn').addEventListener('click', () => {
      sendRuntimeMessage({ type: 'OPEN_ACTIVITY_PAGE', mode: 'likes' });
    });
    $('startLikesBtn').addEventListener('click', () => runYourActivityCleanup('likes'));

    $('openCommentsPageBtn').addEventListener('click', () => {
      sendRuntimeMessage({ type: 'OPEN_ACTIVITY_PAGE', mode: 'comments' });
    });
    $('startCommentsBtn').addEventListener('click', () => runYourActivityCleanup('comments'));

    $('openDirectInboxBtn').addEventListener('click', () => {
      sendRuntimeMessage({ type: 'OPEN_DIRECT_INBOX' });
    });
    $('inspectDirectBtn').addEventListener('click', async () => {
      const res = await sendRuntimeMessage({ type: 'INSPECT_DIRECT_CHAT' });
      if (res && res.ok) {
        addLog(`Inspect: grids=${res.grids}, rows=${res.rows}, moreBtns=${res.moreBtns}, dialogs=${JSON.stringify(res.dialogs)}`, 'info');
      } else {
        addLog(`Inspect failed: ${(res && res.error) || 'Unknown error'}`, 'err');
      }
    });
    $('openExportDirectBtn').addEventListener('click', () => {
      sendRuntimeMessage({ type: 'OPEN_DIRECT_INBOX' });
    });
    $('startUnsendBtn').addEventListener('click', runDirectUnsend);
    $('deleteOpenChatBtn').addEventListener('click', runDeleteOpenChat);
    $('startExportBtn').addEventListener('click', runExportOpenChat);

    $('peopleModeBar').addEventListener('click', (e) => {
      const pill = e.target.closest('.pill');
      if (!pill) return;
      const mode = pill.dataset.mode;
      if (mode !== state.peopleMode) {
        state.peopleMode = mode;
        state.selectedPeopleIds.clear();
        $('peopleModeBar').querySelectorAll('.pill').forEach((p) => p.classList.toggle('active', p === pill));
        renderPeople();
        if (getActivePeopleList().length === 0 && state.api) loadPeople(false);
      }
    });
    $('refreshPeopleBtn').addEventListener('click', () => loadPeople(false));
    $('loadMorePeopleBtn').addEventListener('click', () => loadPeople(true));
    $('peopleSearch').addEventListener('input', renderPeople);
    $('peopleSelectAll').addEventListener('click', () => {
      for (const u of getVisiblePeople()) state.selectedPeopleIds.add(String(u.pk || u.id));
      renderPeople();
    });
    $('peopleClearSel').addEventListener('click', () => {
      state.selectedPeopleIds.clear();
      renderPeople();
    });
    $('removePeopleBtn').addEventListener('click', runBulkPeopleRemoval);

    $('clearLogBtn').addEventListener('click', () => {
      $('logBox').innerHTML = '';
    });
    $('copyLogBtn').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('logBox').innerText);
        addLog('Copied log to clipboard.', 'info');
      } catch {
        addLog('Clipboard copy unavailable.', 'warn');
      }
    });

    $('confirmCancelBtn').addEventListener('click', () => closeConfirm(false));
    $('confirmOkBtn').addEventListener('click', () => closeConfirm(true));
    $('confirmModal').addEventListener('click', (e) => {
      if (e.target === $('confirmModal')) closeConfirm(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('confirmModal').classList.contains('hidden')) {
        closeConfirm(false);
      }
    });

    window.addEventListener('beforeunload', (e) => {
      if (state.runner.running) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    initEventListeners();
    tryDetectSession(false);
  });
})();
