; Установщик MyPal для Windows (Inno Setup). Собирается в GitHub Actions: .github/workflows/windows.yml
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{7C1E2B54-4E7A-4E61-9C2E-6D0F3B1A9C51}
AppName=MyPal
AppVersion={#AppVersion}
AppPublisher=MyPal
DefaultDirName={localappdata}\Programs\MyPal
DefaultGroupName=MyPal
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\build\installer
OutputBaseFilename=MyPal-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
UninstallDisplayName=MyPal — ИИ-напарник для Minecraft

[Languages]
Name: "ru"; MessagesFile: "compiler:Languages\Russian.isl"

[Tasks]
Name: "desktopicon"; Description: "Ярлык на рабочем столе"; GroupDescription: "Ярлыки:"

[Files]
Source: "..\build\win\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[InstallDelete]
; при обновлении убираем старый код (данные пользователя лежат в %APPDATA%\MyPal и не трогаются)
Type: filesandordirs; Name: "{app}\app"

[Icons]
Name: "{group}\MyPal"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MyPal.vbs"""; WorkingDir: "{app}"
Name: "{group}\MyPal (с журналом)"; Filename: "{app}\MyPal-console.cmd"; WorkingDir: "{app}"
Name: "{group}\Остановить MyPal"; Filename: "{app}\MyPal-stop.cmd"; WorkingDir: "{app}"
Name: "{group}\Удалить MyPal"; Filename: "{uninstallexe}"
Name: "{autodesktop}\MyPal"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MyPal.vbs"""; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\MyPal.vbs"""; Description: "Запустить MyPal"; Flags: postinstall nowait skipifsilent

[UninstallRun]
Filename: "{app}\MyPal-stop.cmd"; Flags: runhidden; RunOnceId: "StopMyPal"
