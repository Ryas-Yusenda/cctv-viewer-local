import { useEffect, useRef, useState } from 'react';
import { PictureInPicture2 } from 'lucide-react';
import type Hls from 'hls.js';
import type { StreamInfo } from '../types/camera';

type PlaybackState = 'connecting' | 'playing' | 'offline';

interface Props {
  stream: StreamInfo | null;
  refreshToken: number;
  onStateChange: (state: PlaybackState) => void;
}

export default function StreamPlayer({ stream, refreshToken, onStateChange }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [fallback, setFallback] = useState(false);
  const [pipAvailable, setPipAvailable] = useState(false);
  const [pipActive, setPipActive] = useState(false);
  const [pipError, setPipError] = useState('');

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const syncPictureInPicture = () => setPipActive(document.pictureInPictureElement === video);
    setPipAvailable(document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function');
    video.addEventListener('enterpictureinpicture', syncPictureInPicture);
    video.addEventListener('leavepictureinpicture', syncPictureInPicture);
    return () => {
      video.removeEventListener('enterpictureinpicture', syncPictureInPicture);
      video.removeEventListener('leavepictureinpicture', syncPictureInPicture);
    };
  }, []);

  async function togglePictureInPicture() {
    const video = videoRef.current;
    if (!video) return;
    setPipError('');
    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
      } else {
        await video.requestPictureInPicture();
      }
    } catch {
      setPipError('Picture-in-Picture could not be started.');
    }
  }

  useEffect(() => {
    if (!stream || !videoRef.current) return;
    const video = videoRef.current;
    let active = true;
    let peer: RTCPeerConnection | undefined;
    let hls: Hls | undefined;
    let whepResource: string | undefined;
    let fallbackUsed = false;
    let hasPlayed = false;
    let playbackTimeout: number;
    const negotiationController = new AbortController();
    setFallback(false);
    onStateChange('connecting');

    const releaseWhepResource = () => {
      if (!whepResource) return;
      const resource = whepResource;
      whepResource = undefined;
      void fetch(resource, { method: 'DELETE', keepalive: true }).catch(() => undefined);
    };

    const startHls = async () => {
      if (!active || fallbackUsed) return;
      fallbackUsed = true;
      negotiationController.abort();
      peer?.close();
      peer = undefined;
      releaseWhepResource();
      setFallback(true);
      try {
        const { default: Hls } = await import('hls.js');
        if (!active) return;
        if (Hls.isSupported()) {
          hls = new Hls({ enableWorker: true, lowLatencyMode: true });
          hls.loadSource(stream.hlsUrl);
          hls.attachMedia(video);
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            void video.play().then(() => {
              if (active) {
                hasPlayed = true;
                onStateChange('playing');
              }
            }).catch(() => active && onStateChange('offline'));
          });
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (data.fatal && active) onStateChange('offline');
          });
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = stream.hlsUrl;
          video.addEventListener('loadedmetadata', () => {
            void video.play().then(() => {
              if (active) {
                hasPlayed = true;
                onStateChange('playing');
              }
            }).catch(() => active && onStateChange('offline'));
          }, { once: true });
          video.addEventListener('error', () => active && onStateChange('offline'), { once: true });
        } else {
          onStateChange('offline');
        }
      } catch {
        if (active) onStateChange('offline');
      }
    };

    playbackTimeout = window.setTimeout(() => {
      if (active && !hasPlayed) startHls();
    }, 12000);
    const startWebRtc = async () => {
      try {
        peer = new RTCPeerConnection({ iceServers: [] });
        peer.addTransceiver('video', { direction: 'recvonly' });
        peer.addTransceiver('audio', { direction: 'recvonly' });
        peer.ontrack = (event) => {
          if (active) {
            video.srcObject = event.streams[0];
            void video.play().then(() => {
              if (active) {
                hasPlayed = true;
                onStateChange('playing');
              }
            }).catch(() => active && onStateChange('offline'));
          }
        };
        peer.onconnectionstatechange = () => {
          if (peer?.connectionState === 'failed' || peer?.connectionState === 'disconnected') startHls();
        };
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise<void>((resolve, reject) => {
          const gatheringPeer = peer;
          if (!gatheringPeer || gatheringPeer.iceGatheringState === 'complete') return resolve();
          const onIceGatheringStateChange = () => {
            if (gatheringPeer.iceGatheringState === 'complete') {
              window.clearTimeout(timeout);
              gatheringPeer.removeEventListener('icegatheringstatechange', onIceGatheringStateChange);
              resolve();
            }
          };
          const timeout = window.setTimeout(() => {
            gatheringPeer.removeEventListener('icegatheringstatechange', onIceGatheringStateChange);
            reject(new Error('ICE gathering timed out'));
          }, 5000);
          gatheringPeer.addEventListener('icegatheringstatechange', onIceGatheringStateChange);
          onIceGatheringStateChange();
        });
        const response = await fetch(stream.webrtcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/sdp', accept: 'application/sdp' },
          body: peer.localDescription?.sdp,
          signal: negotiationController.signal
        });
        if (!response.ok) throw new Error('WebRTC negotiation failed');
        const location = response.headers.get('location');
        if (location) whepResource = new URL(location, window.location.href).href;
        await peer.setRemoteDescription({ type: 'answer', sdp: await response.text() });
      } catch {
        if (active) startHls();
      }
    };

    void startWebRtc();
    return () => {
      active = false;
      window.clearTimeout(playbackTimeout);
      negotiationController.abort();
      hls?.destroy();
      peer?.close();
      video.pause();
      video.srcObject = null;
      video.removeAttribute('src');
      video.load();
      releaseWhepResource();
      void fetch(`/api/streams/${stream.id}/hls`, { method: 'DELETE', keepalive: true }).catch(() => undefined);
    };
  }, [stream, refreshToken, onStateChange]);

  return (
    <>
      <video
        ref={videoRef}
        className="stream-video"
        autoPlay
        muted
        playsInline
        aria-label="Live camera stream"
        data-fallback={fallback}
      />
      <button
        className={`pip-button ${pipActive ? 'pip-button-active' : ''}`}
        type="button"
        aria-label={pipActive ? 'Exit picture-in-picture' : 'Enter picture-in-picture'}
        title={pipAvailable ? (pipActive ? 'Exit picture-in-picture' : 'Picture-in-picture') : 'Picture-in-picture is not supported by this browser'}
        disabled={!pipAvailable}
        onClick={() => void togglePictureInPicture()}
      >
        <PictureInPicture2 size={16} aria-hidden="true" />
      </button>
      {pipError && <span className="pip-error" role="alert">{pipError}</span>}
    </>
  );
}
