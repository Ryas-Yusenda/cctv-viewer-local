import { useState, type FormEvent } from 'react';
import { LoaderCircle, X } from 'lucide-react';
import { api } from '../services/api';
import type { Camera, CameraInput } from '../types/camera';

interface Props {
  camera: Camera | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export default function CameraDialog({ camera, onClose, onSaved }: Props) {
  const [name, setName] = useState(camera?.name ?? '');
  const [rtspUrl, setRtspUrl] = useState(camera?.rtspUrl ?? '');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [clearCredentials, setClearCredentials] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<{ online: boolean; message: string } | null>(null);
  const [error, setError] = useState('');

  function credentialInput(): Pick<CameraInput, 'username' | 'password'> {
    return {
      ...(username ? { username } : {}),
      ...(password ? { password } : {})
    };
  }

  async function testConnection() {
    setTesting(true);
    setError('');
    setTestResult(null);
    try {
      setTestResult(await api.testCamera({ rtspUrl, ...credentialInput() }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Connection test failed.');
    } finally {
      setTesting(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const input: CameraInput = {
        name,
        rtspUrl,
        ...credentialInput(),
        ...(clearCredentials ? { clearCredentials: true } : {})
      };
      if (camera) await api.updateCamera(camera.id, input);
      else await api.createCamera(input);
      await onSaved();
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Camera could not be saved.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="camera-dialog" role="dialog" aria-modal="true" aria-labelledby="camera-dialog-title">
        <div className="dialog-heading">
          <div>
            <span className="eyebrow">{camera ? 'CAMERA SETTINGS' : 'NEW DEVICE'}</span>
            <h2 id="camera-dialog-title">{camera ? 'Edit camera' : 'Add camera'}</h2>
          </div>
          <button className="icon-button" type="button" aria-label="Close dialog" onClick={onClose}><X size={19} /></button>
        </div>

        <form onSubmit={save}>
          <label>
            Camera name
            <input autoFocus required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} placeholder="Front entrance" />
          </label>
          <label>
            RTSP URL
            <input required value={rtspUrl} onChange={(event) => setRtspUrl(event.target.value)} placeholder="rtsp://192.168.1.100:554/..." autoComplete="url" />
            <span className="field-note">Enter the complete local RTSP address provided by your camera.</span>
          </label>
          <div className="form-row">
            <label>
              Username <span className="optional">(optional)</span>
              <input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="off" placeholder={camera?.credentialsConfigured ? 'Saved securely' : 'Username'} />
            </label>
            <label>
              Password <span className="optional">(optional)</span>
              <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" placeholder={camera?.credentialsConfigured ? 'Saved securely' : 'Password'} />
            </label>
          </div>
          {camera?.credentialsConfigured && (
            <label className="checkbox-field">
              <input type="checkbox" checked={clearCredentials} onChange={(event) => setClearCredentials(event.target.checked)} />
              Remove saved credentials
            </label>
          )}
          {testResult && (
            <div className={`result-message ${testResult.online ? 'success' : 'failure'}`} role="status">
              <span className={`status-dot ${testResult.online ? 'online' : 'offline'}`} />
              {testResult.message}
            </div>
          )}
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="dialog-actions">
            <button type="button" className="button button-subtle" onClick={onClose}>Cancel</button>
            <button type="button" className="button button-test" onClick={() => void testConnection()} disabled={testing || saving}>
              {testing && <LoaderCircle className="spin" size={16} />}
              {testing ? 'Testing…' : 'Test connection'}
            </button>
            <button type="submit" className="button button-primary" disabled={saving || testing}>
              {saving && <LoaderCircle className="spin" size={16} />}
              {saving ? 'Saving…' : 'Save camera'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
