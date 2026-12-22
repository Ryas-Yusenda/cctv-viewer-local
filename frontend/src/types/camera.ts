export interface Camera {
  id: number;
  name: string;
  rtspUrl: string;
  credentialsConfigured: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CameraInput {
  name: string;
  rtspUrl: string;
  username?: string;
  password?: string;
  clearCredentials?: boolean;
}

export interface StreamInfo {
  id: number;
  path: string;
  webrtcUrl: string;
  hlsUrl: string;
  statusUrl: string;
}

export interface CameraStatus {
  online: boolean;
  error: string | null;
}
