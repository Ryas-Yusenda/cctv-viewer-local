#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

[Setup]
AppId={{69E15049-36D2-4A8B-B7A0-2D843A7D4D11}
AppName=Local CCTV
AppVersion={#AppVersion}
AppPublisher=Local CCTV
DefaultDirName={localappdata}\Programs\Local CCTV
DefaultGroupName=Local CCTV
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
SetupIconFile=..\build\icon.ico
UninstallDisplayIcon={app}\LocalCctvTray.exe
OutputDir=..\release
OutputBaseFilename=Local-CCTV-Setup-{#AppVersion}-x64
WizardStyle=modern
Compression=lzma2
SolidCompression=yes
CloseApplications=no
RestartApplications=no
Uninstallable=yes

[Files]
Source: "..\dist\LocalCctvTray.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\build\icon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\node-runtime\node.exe"; DestDir: "{app}\node-runtime"; Flags: ignoreversion
Source: "..\backend\package.json"; DestDir: "{app}\backend"; Flags: ignoreversion
Source: "..\backend\src\*"; DestDir: "{app}\backend\src"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\backend\node_modules\*"; DestDir: "{app}\backend\node_modules"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\frontend\dist\*"; DestDir: "{app}\frontend\dist"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\mediamtx\mediamtx.exe"; DestDir: "{app}\mediamtx"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Local CCTV"; Filename: "{app}\LocalCctvTray.exe"; IconFilename: "{app}\icon.ico"
Name: "{autodesktop}\Local CCTV"; Filename: "{app}\LocalCctvTray.exe"; IconFilename: "{app}\icon.ico"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"; Flags: unchecked

[Run]
Filename: "{app}\LocalCctvTray.exe"; Description: "Start Local CCTV (opens Google Chrome)"; Flags: postinstall nowait skipifsilent

[UninstallRun]
Filename: "{app}\LocalCctvTray.exe"; Parameters: "--uninstall"; Flags: runhidden waituntilterminated; RunOnceId: "StopLocalCCTV"

[Code]
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  TrayExecutable: String;
begin
  Result := '';
  TrayExecutable := ExpandConstant('{app}\LocalCctvTray.exe');
  if FileExists(TrayExecutable) then
  begin
    if not Exec(TrayExecutable, '--quit', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
      Result := 'Could not close the Local CCTV tray app. Close it from the tray menu and try again.'
    else if ResultCode <> 0 then
      Result := 'Local CCTV could not stop safely. Close it from the tray menu and try again.';
  end;
end;