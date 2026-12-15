const INSTAGRAM_API_BASE = 'https://www.instagram.com/api/v1';
const NUMERIC_ID_RE = /^\d{1,30}$/;
const MEDIA_ID_RE = /^\d{1,30}(_\d{1,30})?$/;
const MAX_RETRY_WAIT_MS = 120000;

function assertNumericId(value, fieldName = 'id') {
  const str = typeof value === 'string' ? value.trim() : String(value ?? '');
  if (!NUMERIC_ID_RE.test(str)) {
    throw new InstagramApiError(`Invalid Instagram ${fieldName}.`, 400);
  }
  return str;
}

function assertMediaId(value, fieldName = 'mediaId') {
  const str = typeof value === 'string' ? value.trim() : String(value ?? '');
  if (!MEDIA_ID_RE.test(str)) {
    throw new InstagramApiError(`Invalid Instagram ${fieldName}.`, 400);
  }
  return str;
}

function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const clampedMs = Math.min(MAX_RETRY_WAIT_MS, Math.max(0, Math.trunc(ms) || 0));
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, clampedMs);

    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

class InstagramApiError extends Error {
  constructor(message, status, code = null, payload = null) {
    super(message);
    this.name = 'InstagramApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

class InstagramAPI {
  constructor({ csrfToken, appId = '936619743392459', wwwClaim = '0', onRateLimit = null, onLog = null, fetchImpl = null } = {}) {
    this.csrfToken = csrfToken || '';
    this.appId = appId || '936619743392459';
    this.wwwClaim = wwwClaim || '0';
    this.onRateLimit = onRateLimit;
    this.onLog = onLog;
    this.fetchImpl = fetchImpl || globalThis.fetch.bind(globalThis);
  }

  async request(method, path, { signal = null, maxRetries = 3, body = null } = {}) {
    if (!this.csrfToken) {
      throw new InstagramApiError('No Instagram CSRF token available. Open instagram.com and reconnect.', 401);
    }

    const url = `${INSTAGRAM_API_BASE}${path}`;
    let attempt = 0;

    while (true) {
      if (signal && signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const headers = {
        'X-CSRFToken': this.csrfToken,
        'X-IG-App-ID': this.appId,
        'X-Requested-With': 'XMLHttpRequest',
        Accept: '*/*'
      };
      if (this.wwwClaim) {
        headers['X-IG-WWW-Claim'] = this.wwwClaim;
      }

      const fetchOpts = {
        method,
        headers,
        signal,
        credentials: 'include'
      };

      if (body !== null && body !== undefined) {
        if (body instanceof URLSearchParams) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
          fetchOpts.body = body.toString();
        } else if (typeof body === 'string') {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
          fetchOpts.body = body;
        } else {
          headers['Content-Type'] = 'application/json';
          fetchOpts.body = JSON.stringify(body);
        }
      }

      let response;
      try {
        response = await this.fetchImpl(url, fetchOpts);
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        attempt += 1;
        if (attempt > maxRetries) {
          throw new InstagramApiError(`Network error: ${err.message || err}`, 0);
        }
        const backoffMs = Math.min(30000, 1500 * Math.pow(2, attempt - 1));
        if (this.onLog) this.onLog(`Network error, retrying in ${(backoffMs / 1000).toFixed(1)}s...`, 'warn');
        await sleepWithSignal(backoffMs, signal);
        continue;
      }

      const nextClaim = response.headers.get('x-ig-set-www-claim');
      if (nextClaim && /^[\x21-\x7E]{1,256}$/.test(nextClaim)) {
        this.wwwClaim = nextClaim;
      }

      if (response.status === 429) {
        const hdr = response.headers.get('Retry-After');
        const waitSec = hdr && Number.isFinite(Number(hdr)) && Number(hdr) > 0 ? Number(hdr) : 30;
        const waitMs = Math.min(MAX_RETRY_WAIT_MS, Math.ceil(waitSec * 1000) + 500);
        attempt += 1;
        if (attempt > maxRetries) {
          throw new InstagramApiError('Rate limited by Instagram (429). Wait a few minutes before resuming.', 429, 'rate_limited');
        }
        if (this.onRateLimit) this.onRateLimit(waitMs);
        if (this.onLog) this.onLog(`Rate limited (429). Waiting ${(waitMs / 1000).toFixed(1)}s...`, 'warn');
        await sleepWithSignal(waitMs, signal);
        continue;
      }

      if (response.status >= 500 && response.status < 600) {
        attempt += 1;
        if (attempt > maxRetries) {
          throw new InstagramApiError(`Instagram server error (${response.status}).`, response.status);
        }
        const backoffMs = Math.min(30000, 1500 * Math.pow(2, attempt - 1));
        if (this.onLog) this.onLog(`Server error ${response.status}, retrying in ${(backoffMs / 1000).toFixed(1)}s...`, 'warn');
        await sleepWithSignal(backoffMs, signal);
        continue;
      }

      let payload = null;
      const contentType = response.headers.get('Content-Type') || '';
      if (contentType.includes('application/json')) {
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
      } else {
        if ((response.redirected && response.url && response.url.includes('/accounts/login')) || contentType.includes('text/html')) {
          throw new InstagramApiError(
            'Instagram session expired or redirected to login. Refresh instagram.com and reconnect.',
            401,
            'login_required'
          );
        }
        try {
          payload = await response.text();
        } catch {
          payload = null;
        }
      }

      if (!response.ok) {
        const msg =
          (payload && typeof payload === 'object' && (payload.feedback_message || payload.message)) ||
          `HTTP ${response.status}`;
        const stopCodes = new Set(['challenge_required', 'checkpoint_required', 'feedback_required', 'login_required']);
        let code = null;
        if (payload && typeof payload === 'object') {
          if (payload.require_login) code = 'login_required';
          else if (stopCodes.has(payload.error_type)) code = payload.error_type;
          else if (stopCodes.has(payload.message)) code = payload.message;
          else code = payload.error_type || payload.message || null;
        }
        if (stopCodes.has(code)) {
          throw new InstagramApiError(
            `Instagram security check (${code}): ${msg}`,
            response.status,
            code,
            payload
          );
        }
        throw new InstagramApiError(msg, response.status, code, payload);
      }

      return payload;
    }
  }

  async getCurrentUser(signal = null) {
    return this.request('GET', '/accounts/current_user/?edit=true', { signal });
  }

  async getUserInfo(userId, signal = null) {
    const uid = assertNumericId(userId, 'userId');
    return this.request('GET', `/users/${uid}/info/`, { signal });
  }

  async getFollowing(userId, maxId = null, count = 50, signal = null) {
    const uid = assertNumericId(userId, 'userId');
    const params = new URLSearchParams();
    params.set('count', String(Math.min(100, Math.max(1, Math.floor(count) || 50))));
    if (maxId) params.set('max_id', String(maxId));
    return this.request('GET', `/friendships/${uid}/following/?${params.toString()}`, { signal });
  }

  async getFollowers(userId, maxId = null, count = 50, signal = null) {
    const uid = assertNumericId(userId, 'userId');
    const params = new URLSearchParams();
    params.set('count', String(Math.min(100, Math.max(1, Math.floor(count) || 50))));
    if (maxId) params.set('max_id', String(maxId));
    return this.request('GET', `/friendships/${uid}/followers/?${params.toString()}`, { signal });
  }

  async unfollowUser(targetUserId, signal = null) {
    const uid = assertNumericId(targetUserId, 'targetUserId');
    return this.request('POST', `/friendships/destroy/${uid}/`, {
      body: new URLSearchParams({ user_id: uid }),
      signal,
      maxRetries: 1
    });
  }

  async removeFollower(targetUserId, signal = null) {
    const uid = assertNumericId(targetUserId, 'targetUserId');
    return this.request('POST', `/friendships/remove_follower/${uid}/`, {
      body: new URLSearchParams({ user_id: uid }),
      signal,
      maxRetries: 1
    });
  }

  async getLikedPosts(maxId = null, signal = null) {
    const params = new URLSearchParams();
    if (maxId) params.set('max_id', String(maxId));
    const q = params.toString();
    return this.request('GET', `/feed/liked/${q ? '?' + q : ''}`, { signal });
  }

  async unlikePost(mediaId, signal = null) {
    const mid = assertMediaId(mediaId, 'mediaId');
    const numericPrefix = mid.split('_')[0];
    try {
      return await this.request('POST', `/web/likes/${numericPrefix}/unlike/`, {
        body: '',
        signal,
        maxRetries: 1
      });
    } catch (err) {
      if (err && err.status === 404) {
        return this.request('POST', `/media/${mid}/unlike/`, {
          body: '',
          signal,
          maxRetries: 1
        });
      }
      throw err;
    }
  }

  async getInboxThreads(cursor = null, limit = 20, signal = null) {
    const params = new URLSearchParams();
    params.set('persistentBadging', 'true');
    params.set('limit', String(Math.min(40, Math.max(1, Math.floor(limit) || 20))));
    params.set('thread_message_limit', '10');
    if (cursor) params.set('cursor', String(cursor));
    return this.request('GET', `/direct_v2/inbox/?${params.toString()}`, { signal });
  }

  async getThreadMessages(threadId, cursor = null, signal = null) {
    const tid = assertNumericId(threadId, 'threadId');
    const params = new URLSearchParams();
    params.set('limit', '20');
    if (cursor) params.set('cursor', String(cursor));
    return this.request('GET', `/direct_v2/threads/${tid}/?${params.toString()}`, { signal });
  }

  async unsendMessage(threadId, itemId, signal = null) {
    const tid = assertNumericId(threadId, 'threadId');
    const iid = assertNumericId(itemId, 'itemId');
    return this.request('POST', `/direct_v2/threads/${tid}/items/${iid}/delete/`, {
      body: '',
      signal,
      maxRetries: 1
    });
  }

  async hideThread(threadId, signal = null) {
    const tid = assertNumericId(threadId, 'threadId');
    return this.request('POST', `/direct_v2/threads/${tid}/hide/`, {
      body: new URLSearchParams({ should_move_future_requests_to_spam: 'false' }),
      signal,
      maxRetries: 1
    });
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    INSTAGRAM_API_BASE,
    assertNumericId,
    assertMediaId,
    sleepWithSignal,
    InstagramApiError,
    InstagramAPI
  };
}
