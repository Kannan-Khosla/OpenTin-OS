export const OS_MODE = import.meta.env.VITE_OPENTIN_OS_MODE === 'true';
export const API_BASE_URL = OS_MODE ? '/inventory' : import.meta.env.VITE_API_BASE_URL ?? (import.meta.env.DEV ? 'http://127.0.0.1:8000' : '');

export function signInUrl(location = window.location) {
  const destination = location.pathname.startsWith('/inventory/')
    ? `${location.pathname}${location.search}${location.hash}`
    : '/inventory/';
  return `/?returnTo=${encodeURIComponent(destination)}`;
}

export const authNavigation = { replace: (url) => window.location.replace(url) };

let activeRequests = 0;
let csrfToken = '';
const activityListeners = new Set();
const inFlightGetRequests = new Map();
export const AUTH_EXPIRED_EVENT = 'opentin:auth-expired';
export const READ_TIMEOUT_MS = 30_000;

function readSignal(callerSignal) {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(callerSignal.reason);
  // The deadline stays attached after headers, including response.json()/blob().
  const timer = setTimeout(() => controller.abort(new DOMException('This read took too long. Try again.', 'TimeoutError')), READ_TIMEOUT_MS);
  controller.signal.addEventListener('abort', () => {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', forwardAbort);
  }, { once: true });
  if (callerSignal?.aborted) forwardAbort();
  else callerSignal?.addEventListener('abort', forwardAbort, { once: true });
  return controller.signal;
}

function notifyActivityListeners() {
  activityListeners.forEach((listener) => listener());
}

export function subscribeToApiActivity(listener) {
  activityListeners.add(listener);
  return () => activityListeners.delete(listener);
}

export function getApiActivitySnapshot() {
  return activeRequests > 0;
}

export async function apiFetch(input, init = {}) {
  const { quiet = false, ...requestInit } = init;
  const method = String(requestInit.method || (input instanceof Request && input.method) || 'GET').toUpperCase();
  const callerSignal = requestInit.signal || (input instanceof Request ? input.signal : undefined);
  const requestKey = method === 'GET' && !callerSignal ? String(input) : null;
  if (requestKey && inFlightGetRequests.has(requestKey)) {
    const response = await inFlightGetRequests.get(requestKey);
    return typeof response.clone === 'function' ? response.clone() : response;
  }

  if (!quiet) {
    activeRequests += 1;
    if (activeRequests === 1) notifyActivityListeners();
  }
  const headers = new Headers(requestInit.headers || {});
  if (OS_MODE && !['GET', 'HEAD', 'OPTIONS'].includes(method)) headers.set('X-Minute-Book', '1');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) headers.set('X-CSRF-Token', csrfToken);
  try {
    const request = globalThis.fetch(input, { ...requestInit, credentials: 'include', headers, ...(method === 'GET' ? { signal: readSignal(callerSignal) } : {}) });
    if (requestKey) inFlightGetRequests.set(requestKey, request);
    const response = await request;
    csrfToken = response.headers?.get?.('X-CSRF-Token') || csrfToken;
    if (response.status === 401) globalThis.dispatchEvent?.(new Event(AUTH_EXPIRED_EVENT));
    return requestKey && typeof response.clone === 'function' ? response.clone() : response;
  } finally {
    if (requestKey) inFlightGetRequests.delete(requestKey);
    if (!quiet) {
      activeRequests = Math.max(0, activeRequests - 1);
      if (activeRequests === 0) notifyActivityListeners();
    }
  }
}
