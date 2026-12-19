import type { AppState } from './types';
let token = '';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
export async function request<T>(route: string, body?: Record<string, unknown>, method = 'POST'): Promise<T> {
  let response: Response;
  const syncGroups = route === '/api/groups/sync';
  try {
    response = await fetch(route, {
      method: body === undefined ? 'GET' : method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json', 'X-Bridge-Token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(route === '/api/credentials' || syncGroups ? 60_000 : 20_000)
    });
  } catch {
    if (route === '/api/permissions/check') throw new ApiError('未能确认检测状态，请检查连接后重试。', 0);
    if (syncGroups) throw new ApiError('暂时无法确认群聊同步结果，请检查连接后重试。', 0);
    throw new ApiError(body === undefined ? '暂时无法连接本机服务，正在尝试恢复。' : '提交结果尚未确认，请先查看任务记录，避免重复发送。', 0);
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(result.error || `操作未完成（${response.status}）`, response.status);
  return result as T;
}
export async function getState(): Promise<AppState> {
  const state = await request<AppState>('/api/state');
  token = state.csrfToken;
  return state;
}
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : '操作未完成，请稍后重试。'; }
