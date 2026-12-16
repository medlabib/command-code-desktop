; Command Code Desktop - Inno Setup 6 installer script.
;
; Build with the wrapper (recommended):
;   powershell -ExecutionPolicy Bypass -File installer\build.ps1
; or directly:
;   ISCC.exe /DMyAppVersion=0.0.1 installer\command-code-desktop.iss
;
; MyAppVersion may be overridden from the command line with /DMyAppVersion=...
; (build.ps1 does this automatically). All relative paths below are resolved
; from this script's directory (installer\).
;
; Requirements:
;   - Inno Setup 6.3 or newer (uses the x64compatible architecture identifiers).
;   - target\release\command-code-desktop.exe must already be built.
;   - Output goes to ..\dist\CommandCodeDesktop-Setup-<version>.exe.
;
; The installer is per-user by default (PrivilegesRequired=lowest, no admin
; rights needed). {autopf} then resolves to {localappdata}\Programs, {group} to
; the current user's Start Menu programs folder, and {autodesktop} to the
; current user's desktop. /ALLUSERS and /CURRENTUSER are accepted on the
; command line for CI.

#ifndef MyAppVersion
  #define MyAppVersion "0.0.1"
#endif

#define MyAppName "Command Code Desktop"
#define MyAppExeName "command-code-desktop.exe"
#define MyAppPublisher "medlabib"
#define MyAppURL "https://github.com/medlabib/command-code-desktop"

[Setup]
; Stable application identifier: future versions upgrade/uninstall the same
; per-user installation (double braces are required by Inno Setup).
AppId={{1C0412D6-E5BA-4924-BC99-98B0A6586067}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
AppUpdatesURL={#MyAppURL}
; Keep the Setup.exe file metadata in sync with the version being built. The
; default is 0.0.1; build.ps1 only passes numeric versions here.
VersionInfoVersion={#MyAppVersion}
VersionInfoProductVersion={#MyAppVersion}
VersionInfoCompany={#MyAppPublisher}
VersionInfoProductName={#MyAppName}
VersionInfoDescription={#MyAppName} Setup
; Default to a per-user install (no elevation). commandline lets CI pass
; /CURRENTUSER or /ALLUSERS explicitly without showing the privilege dialog.
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline
DefaultDirName={autopf}\Command Code Desktop
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
OutputDir=..\dist
OutputBaseFilename=CommandCodeDesktop-Setup-{#MyAppVersion}
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
; Optional desktop shortcut; left unchecked unless the user ticks it or
; passes /TASKS=desktopicon.
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "..\target\release\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
