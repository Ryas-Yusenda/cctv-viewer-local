import type { Camera, CameraInput, CameraStatus, StreamInfo } from '../types/camera';

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}

export interface AuthStatus {
  configured: boolean;
  authenticated: boolean;
}

export interface HealthStatus {
  status: string;
  mediaMtx: string;
  maxActiveStreams: number;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...init?.headers
    }
  });
  let result: ApiResponse<T>;
  try {
    result = await response.json() as ApiResponse<T>;
  } catch {
    throw new Error('The server returned an invalid response.');
  }
  if (!response.ok || !result.success || result.data === undefined) {
    throw new Error(result.error || `Request failed (${response.status}).`);
  }
  return result.data;
}

export const api = {
  health: () => request<HealthStatus>('/api/health'),
  authStatus: () => request<AuthStatus>('/api/auth/status'),
  setupAdmin: (password: string) => request<{ authenticated: boolean }>('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ password })
  }),
  login: (password: string) => request<{ authenticated: boolean }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ password })
  }),
  logout: () => request<{ authenticated: boolean }>('/api/auth/logout', {
    method: 'POST'
  }),
  cameras: () => request<Camera[]>('/api/cameras'),
  camera: (id: number) => request<Camera>(`/api/cameras/${id}`),
  createCamera: (input: CameraInput) => request<Camera>('/api/cameras', {
    method: 'POST',
    body: JSON.stringify(input)
  }),
  updateCamera: (id: number, input: CameraInput) => request<Camera>(`/api/cameras/${id}`, {
    method: 'PUT',
    body: JSON.stringify(input)
  }),
  deleteCamera: (id: number) => request<{ id: number }>(`/api/cameras/${id}`, {
    method: 'DELETE'
  }),
  testCamera: (input: Pick<CameraInput, 'rtspUrl' | 'username' | 'password'>) => request<{ online: boolean; message: string }>('/api/cameras/test', {
    method: 'POST',
    body: JSON.stringify(input)
  }),
  stream: (id: number) => request<StreamInfo>(`/api/streams/${id}`),
  cameraStatus: (id: number) => request<CameraStatus>(`/api/cameras/${id}/status`)
};
