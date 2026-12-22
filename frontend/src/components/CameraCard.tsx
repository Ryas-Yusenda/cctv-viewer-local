import { useCallback, useEffect, useRef, useState } from 'react';
import { Expand, Pencil, RefreshCw, Trash2, VideoOff, X } from 'lucide-react';
import { api } from '../services/api';
import type { Camera, CameraStatus, StreamInfo } from '../types/camera';
import StreamPlayer from './StreamPlayer';

type PlaybackState = 'connecting' | 'reconnecting' | 'playing' | 'offline';

interface Props {
  camera: Camera;
  onEdit: (camera: Camera) => void;
  onDelete: (camera: Camera) => void;
}

export default function CameraCard({ camera, onEdit, onDelete }: Props) {
  const [stream, setStream] = useState<StreamInfo | null>(null);
  const [streamError, setStreamError] = useState(false);
  const [playback, setPlayback] = useState<PlaybackState>('connecting');
  const [status, setStatus] = useState<CameraStatus | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const cardRef = useRef<HTMLElement>(null);
  const lastRetryAt = useRef(0);
  const playbackRef = useRef<PlaybackState>('connecting');

  const handlePlayback = useCallback((state: PlaybackState) => {
    playbackRef.current = state;
    setPlayback(state);
  }, []);

  useEffect(() => {
    let active = true;
    const loadStream = async () => {
      try {
        const result = await api.stream(camera.id);
        if (active) {
          setStream(result);
          setStreamError(false);
        }
      } catch {
        if (active) setStreamError(true);
      }
    };
    void loadStream();
    return () => {
      active = false;
    };
  }, [camera.id, refreshToken]);

  useEffect(() => {
    let active = true;
    let polling = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      try {
        const result = await api.cameraStatus(camera.id);
        if (active) {
          setStatus(result);
          if (result.online && playbackRef.current === 'offline' && Date.now() - lastRetryAt.current > 10000) {
            lastRetryAt.current = Date.now();
            handlePlayback('reconnecting');
            setRefreshToken((value) => value + 1);
          } else if (!result.online && ['connecting', 'reconnecting'].includes(playbackRef.current)) {
            handlePlayback('offline');
          }
        }
      } catch {
        if (active) setStatus({ online: false, error: 'Unable to reach the camera service.' });
      } finally {
        polling = false;
      }
    };
    void poll();
    const interval = window.setInterval(() => void poll(), 5000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [camera.id, handlePlayback]);

  useEffect(() => {
    const onFullscreenChange = () => setFullscreen(document.fullscreenElement === cardRef.current);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  async function toggleFullscreen() {
    if (!cardRef.current) return;
    if (document.fullscreenElement) await document.exitFullscreen();
    else await cardRef.current.requestFullscreen();
  }

  const online = status?.online && playback === 'playing';
  const connecting = !online && (playback === 'connecting' || playback === 'reconnecting') && !streamError && (!status || status.online);
  const hasError = streamError || Boolean(status?.error) || (playback === 'offline' && status?.online);
  const statusLabel = hasError
    ? 'Error'
    : online
      ? 'Streaming'
      : playback === 'reconnecting'
        ? 'Reconnecting'
        : connecting
          ? 'Connecting'
          : 'Offline';

  return (
    <article className={`camera-card ${fullscreen ? 'fullscreen-card' : ''}`} ref={cardRef}>
      <div className="video-frame">
        {stream && !streamError && <StreamPlayer stream={stream} refreshToken={refreshToken} onStateChange={handlePlayback} />}
        {(!online || !stream) && (
          <div className="video-overlay">
            {connecting ? (
              <>
                <span className="loader-ring" />
                <span>{playback === 'reconnecting' ? 'Reconnecting to camera' : 'Connecting to camera'}</span>
              </>
            ) : (
              <>
                <VideoOff size={25} strokeWidth={1.6} />
                <strong>{hasError ? 'Stream error' : 'Camera Offline'}</strong>
                <button className="button button-reconnect" type="button" onClick={() => {
                  handlePlayback('connecting');
                  setStreamError(false);
                  setRefreshToken((value) => value + 1);
                }}>
                  <RefreshCw size={14} /> Reconnect
                </button>
              </>
            )}
          </div>
        )}
        {fullscreen && (
          <button className="fullscreen-exit" type="button" onClick={() => void document.exitFullscreen()} aria-label="Exit fullscreen">
            <X size={19} /> Exit fullscreen
          </button>
        )}
        <button className="fullscreen-button" type="button" onClick={() => void toggleFullscreen()} aria-label={fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}>
          <Expand size={16} />
        </button>
      </div>
      <div className="camera-card-footer">
        <div className="camera-details">
          <span className={`status-dot ${online ? 'online' : connecting ? 'connecting' : hasError ? 'error' : 'offline'}`} />
          <div className="camera-labels">
            <h3 title={camera.name}>{camera.name}</h3>
            <span className="camera-status-text">{statusLabel}</span>
          </div>
        </div>
        <div className="camera-card-actions">
          <button className="icon-button" type="button" aria-label={`Edit ${camera.name}`} title="Edit camera" onClick={() => onEdit(camera)}>
            <Pencil size={16} />
          </button>
          <button className="icon-button camera-action-delete" type="button" aria-label={`Delete ${camera.name}`} title="Delete camera" onClick={() => onDelete(camera)}>
            <Trash2 size={16} />
          </button>
        </div>
      </div>
    </article>
  );
}
