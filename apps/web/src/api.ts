if (typeof window !== 'undefined' && localStorage.getItem('distly_token') !== null) {
  localStorage.removeItem('distly_token');
}

export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (init.body && !(init.body instanceof FormData) && typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, { credentials: 'same-origin', ...init, headers });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { message: text || res.statusText };
  }
  if (!res.ok) {
    const err = new Error(data.message || data.error || `请求失败 (${res.status})`) as Error & { code?: string; data?: any; status?: number };
    err.code = data.code;
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data as T;
}

export async function fetchFileBlob(path: string): Promise<Blob> {
  const res = await fetch(path, { credentials: 'same-origin' });
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try { msg = JSON.parse(text).message || text; } catch {}
    throw new Error(msg || `下载失败 (${res.status})`);
  }
  return res.blob();
}
