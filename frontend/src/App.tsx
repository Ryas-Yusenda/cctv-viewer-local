import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { AlertCircle, Camera as CameraIcon, Check, ChevronDown, ChevronLeft, ChevronRight, Cctv, LayoutGrid, LogOut, Monitor, Moon, Plus, ShieldCheck, Sun } from 'lucide-react';
import CameraCard from './components/CameraCard';
import CameraDialog from './components/CameraDialog';
import AuthScreen from './components/AuthScreen';
import { api } from './services/api';
import type { Camera } from './types/camera';

const layouts = [1, 4, 9, 16, 25, 36, 49, 64] as const;
type Layout = typeof layouts[number];

const themes = [
  { value: 'light', label: 'Light', description: 'Warm and bright', Icon: Sun },
  { value: 'dark', label: 'Dark', description: 'Soft and focused', Icon: Moon },
  { value: 'system', label: 'System', description: 'Follow device setting', Icon: Monitor }
] as const;
type Theme = typeof themes[number]['value'];

function readSavedTheme(): Theme {
  const savedTheme = window.localStorage.getItem('local-cctv-theme');
  return savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'system' ? savedTheme : 'system';
}

function handleListboxArrowNavigation(event: ReactKeyboardEvent<HTMLButtonElement>) {
  const options = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="option"]');
  if (!options?.length) return;
  const currentIndex = Array.from(options).indexOf(event.currentTarget);
  let nextIndex = currentIndex;
  if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % options.length;
  else if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + options.length) % options.length;
  else if (event.key === 'Home') nextIndex = 0;
  else if (event.key === 'End') nextIndex = options.length - 1;
  else return;
  event.preventDefault();
  options[nextIndex].focus();
}

export default function App() {
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [layout, setLayout] = useState<Layout>(4);
  const [maxActiveStreams, setMaxActiveStreams] = useState(16);
  const [cameraPage, setCameraPage] = useState(0);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [authView, setAuthView] = useState<'checking' | 'setup' | 'login' | 'authenticated' | 'unavailable'>('checking');
  const [theme, setTheme] = useState<Theme>(readSavedTheme);
  const [themeOpen, setThemeOpen] = useState(false);
  const [dialogCamera, setDialogCamera] = useState<Camera | null | undefined>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [authError, setAuthError] = useState('');
  const layoutMenuRef = useRef<HTMLDivElement>(null);
  const layoutTriggerRef = useRef<HTMLButtonElement>(null);
  const themeMenuRef = useRef<HTMLDivElement>(null);
  const themeTriggerRef = useRef<HTMLButtonElement>(null);

  const checkAuthentication = useCallback(async () => {
    try {
      const [status, health] = await Promise.all([api.authStatus(), api.health()]);
      setMaxActiveStreams(Math.min(64, Math.max(1, health.maxActiveStreams)));
      setAuthView(status.authenticated ? 'authenticated' : status.configured ? 'login' : 'setup');
      setAuthError('');
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Could not check administrator setup.');
      setAuthView('unavailable');
    }
  }, []);

  useEffect(() => {
    if (layout > maxActiveStreams) {
      setLayout([...layouts].reverse().find((count) => count <= maxActiveStreams) ?? 1);
    }
  }, [layout, maxActiveStreams]);

  useEffect(() => {
    setCameraPage(0);
  }, [layout, cameras.length]);

  const loadCameras = useCallback(async () => {
    try {
      setCameras(await api.cameras());
      setLoadError('');
    } catch (error) {
      if (error instanceof Error && error.message === 'Authentication required.') {
        setAuthView('login');
        setCameras([]);
        return;
      }
      setLoadError(error instanceof Error ? error.message : 'Could not load cameras.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void checkAuthentication();
  }, [checkAuthentication]);

  useEffect(() => {
    if (authView !== 'authenticated') return;
    void loadCameras();
    const interval = window.setInterval(() => void loadCameras(), 30000);
    return () => window.clearInterval(interval);
  }, [authView, loadCameras]);

  useEffect(() => {
    const colorScheme = window.matchMedia('(prefers-color-scheme: dark)');
    const applyTheme = () => {
      const resolvedTheme = theme === 'system' ? (colorScheme.matches ? 'dark' : 'light') : theme;
      document.documentElement.dataset.theme = resolvedTheme;
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', resolvedTheme === 'dark' ? '#171411' : '#f5f0ea');
    };
    const followSystemTheme = () => {
      if (theme === 'system') applyTheme();
    };
    applyTheme();
    colorScheme.addEventListener('change', followSystemTheme);
    window.localStorage.setItem('local-cctv-theme', theme);
    return () => colorScheme.removeEventListener('change', followSystemTheme);
  }, [theme]);

  useEffect(() => {
    if (!layoutOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !layoutMenuRef.current?.contains(event.target)) {
        setLayoutOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLayoutOpen(false);
        layoutTriggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [layoutOpen]);

  useEffect(() => {
    if (!themeOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !themeMenuRef.current?.contains(event.target)) {
        setThemeOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setThemeOpen(false);
        themeTriggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [themeOpen]);

  async function deleteCamera(camera: Camera) {
    if (!window.confirm(`Delete "${camera.name}"? This will remove its saved connection settings.`)) return;
    try {
      await api.deleteCamera(camera.id);
      await loadCameras();
    } catch (error) {
      window.alert(error instanceof Error ? error.message : 'Camera could not be deleted.');
    }
  }

  async function logout() {
    try {
      await api.logout();
      setCameras([]);
      setLoading(true);
      setAuthView('login');
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Could not sign out.');
    }
  }

  const gridClass = `camera-grid grid-layout-${layout}`;
  const availableLayouts = layouts.filter((count) => count <= maxActiveStreams);
  const pageCount = Math.ceil(cameras.length / layout);
  const visibleCameras = cameras.slice(cameraPage * layout, (cameraPage + 1) * layout);

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Local CCTV home">
          <span className="brand-mark"><Cctv size={21} strokeWidth={1.8} /></span>
          <span className="brand-text">LOCAL<span> CCTV</span></span>
        </a>
        <div className="header-right">
          {authView === 'authenticated' && (
            <>
              <div className="network-badge"><span className="status-dot online" /> Local network</div>
              <div className="layout-select-wrap" ref={layoutMenuRef}>
            <button
              ref={layoutTriggerRef}
              className="layout-select-trigger"
              type="button"
              aria-label="Camera grid layout"
              aria-haspopup="listbox"
              aria-expanded={layoutOpen}
              onClick={() => {
                setThemeOpen(false);
                setLayoutOpen((open) => !open);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown' && !layoutOpen) {
                  event.preventDefault();
                  setLayoutOpen(true);
                }
              }}
            >
              <LayoutGrid size={15} aria-hidden="true" />
              <span>{layout} {layout === 1 ? 'camera' : 'cameras'}</span>
              <ChevronDown className={layoutOpen ? 'layout-chevron-open' : ''} size={14} aria-hidden="true" />
            </button>
            {layoutOpen && (
              <div className="layout-dropdown" role="listbox" aria-label="Camera grid layout">
                <span className="layout-dropdown-label">GRID VIEW</span>
                {availableLayouts.map((count) => (
                  <button
                    key={count}
                    className={`layout-option ${layout === count ? 'selected' : ''}`}
                    type="button"
                    role="option"
                    aria-selected={layout === count}
                    onClick={() => {
                      setLayout(count);
                      setLayoutOpen(false);
                      layoutTriggerRef.current?.focus();
                    }}
                    onKeyDown={handleListboxArrowNavigation}
                  >
                    <span className={`layout-preview layout-preview-${count}`} aria-hidden="true">
                      {Array.from({ length: count }, (_, index) => <i key={index} />)}
                    </span>
                    <span className="layout-option-copy">
                      <strong>{count} {count === 1 ? 'camera' : 'cameras'}</strong>
                      <small>{count === 1 ? 'Single view' : `${Math.sqrt(count)} × ${Math.sqrt(count)} grid`}</small>
                    </span>
                    {layout === count && <Check className="layout-option-check" size={16} aria-hidden="true" />}
                  </button>
                ))}
              </div>
            )}
              </div>
              <button className="logout-button" type="button" onClick={() => void logout()} aria-label="Sign out" title="Sign out">
                <LogOut size={16} />
                <span>Sign out</span>
              </button>
              <button className="button button-primary add-camera-button" type="button" aria-label="Add camera" onClick={() => setDialogCamera(null)}>
                <Plus size={17} /> <span>Add camera</span>
              </button>
            </>
          )}
          <div className="theme-select-wrap" ref={themeMenuRef}>
            <button
              ref={themeTriggerRef}
              className="theme-select-trigger"
              type="button"
              aria-label={`Theme: ${themes.find((option) => option.value === theme)?.label}`}
              aria-haspopup="listbox"
              aria-expanded={themeOpen}
              onClick={() => {
                setLayoutOpen(false);
                setThemeOpen((open) => !open);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown' && !themeOpen) {
                  event.preventDefault();
                  setThemeOpen(true);
                }
              }}
            >
              {theme === 'light' ? <Sun size={16} aria-hidden="true" /> : theme === 'dark' ? <Moon size={16} aria-hidden="true" /> : <Monitor size={16} aria-hidden="true" />}
              <span>{themes.find((option) => option.value === theme)?.label}</span>
              <ChevronDown className={themeOpen ? 'theme-chevron-open' : ''} size={14} aria-hidden="true" />
            </button>
            {themeOpen && (
              <div className="theme-dropdown" role="listbox" aria-label="Color theme">
                <span className="theme-dropdown-label">APPEARANCE</span>
                {themes.map(({ value, label, description, Icon }) => (
                  <button
                    key={value}
                    className={`theme-option ${theme === value ? 'selected' : ''}`}
                    type="button"
                    role="option"
                    aria-selected={theme === value}
                    onClick={() => {
                      setTheme(value);
                      setThemeOpen(false);
                      themeTriggerRef.current?.focus();
                    }}
                    onKeyDown={handleListboxArrowNavigation}
                  >
                    <span className="theme-option-icon"><Icon size={16} aria-hidden="true" /></span>
                    <span className="theme-option-copy">
                      <strong>{label}</strong>
                      <small>{description}</small>
                    </span>
                    {theme === value && <Check className="theme-option-check" size={16} aria-hidden="true" />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </header>

      <section className="dashboard">
        {authView === 'checking' ? (
          <div className="page-loading"><span className="loader-ring" /> Checking access…</div>
        ) : authView === 'unavailable' ? (
          <div className="auth-unavailable" role="alert">
            <p>{authError}</p>
            <button className="button button-subtle" type="button" onClick={() => void checkAuthentication()}>Try again</button>
          </div>
        ) : authView !== 'authenticated' ? (
          <AuthScreen mode={authView} onAuthenticated={() => setAuthView('authenticated')} />
        ) : (
          <>
        {loadError && (
          <div className="error-banner" role="alert">
            <AlertCircle size={18} />
            <span>{loadError}</span>
            <button type="button" onClick={() => void loadCameras()}>Retry</button>
          </div>
        )}

        {loading ? (
          <div className="page-loading"><span className="loader-ring" /> Loading cameras…</div>
        ) : !cameras.length ? (
          <div className="empty-state">
            <div className="empty-graphic">
              <span className="empty-orbit orbit-one" />
              <span className="empty-orbit orbit-two" />
              <div className="empty-icon"><CameraIcon size={28} strokeWidth={1.5} /></div>
            </div>
            <h2>No cameras added yet.</h2>
            <p>Connect a camera on your local network to start monitoring.</p>
            <button className="button button-primary empty-add" type="button" onClick={() => setDialogCamera(null)}>
              <Plus size={17} /> Add Your First Camera
            </button>
            <span className="privacy-note"><ShieldCheck size={14} /> Camera streams stay on your local network</span>
          </div>
        ) : (
          <div className="camera-wall">
            {pageCount > 1 && (
              <nav className="camera-wall-toolbar" aria-label="Camera pages">
                <span aria-live="polite">
                  Cameras {cameraPage * layout + 1}–{Math.min((cameraPage + 1) * layout, cameras.length)} of {cameras.length}
                </span>
                <div className="camera-page-actions">
                  <button
                    className="icon-button"
                    type="button"
                    aria-label="Previous camera page"
                    disabled={cameraPage === 0}
                    onClick={() => setCameraPage((page) => Math.max(0, page - 1))}
                  >
                    <ChevronLeft size={17} />
                  </button>
                  <span>{cameraPage + 1} / {pageCount}</span>
                  <button
                    className="icon-button"
                    type="button"
                    aria-label="Next camera page"
                    disabled={cameraPage >= pageCount - 1}
                    onClick={() => setCameraPage((page) => Math.min(pageCount - 1, page + 1))}
                  >
                    <ChevronRight size={17} />
                  </button>
                </div>
              </nav>
            )}
            <div className={gridClass}>
              {visibleCameras.map((camera) => (
                <CameraCard key={camera.id} camera={camera} onEdit={(item) => setDialogCamera(item)} onDelete={(item) => void deleteCamera(item)} />
              ))}
            </div>
          </div>
        )}
          </>
        )}
      </section>
      <footer className="app-footer">
        <span><span className="status-dot online" /> All streams remain on your local network</span>
        <span>LOCAL CCTV <i>·</i> PRIVATE BY DESIGN</span>
      </footer>
      {dialogCamera !== undefined && (
        <CameraDialog camera={dialogCamera} onClose={() => setDialogCamera(undefined)} onSaved={loadCameras} />
      )}
    </main>
  );
}
