[Setup]
AppName=Plasma Control UB
AppVersion=1.0
AppPublisher=Universität Basel/ Paul Hiret
AppPublisherURL=mailto:paul.hiret@unibas.ch
DefaultDirName={pf}\PlasmaControlUB
DefaultGroupName=PlasmaControlUB
DisableProgramGroupPage=yes
OutputDir=installer
OutputBaseFilename=PlasmaControlUB_setup
SetupIconFile=app.ico
Compression=lzma
SolidCompression=yes
WizardStyle=modern

[InstallDelete]
; Libraries of the previous version: mixed with the new ones, they can stop the app from opening
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "dist\PlasmaControlUB\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs
; The app loads these two from its own folder
Source: "app.ico"; DestDir: "{app}"
Source: "splash_900x500.png"; DestDir: "{app}"

[Icons]
Name: "{group}\PlasmaControlUB"; Filename: "{app}\PlasmaControlUB.exe"
Name: "{commondesktop}\PlasmaControlUB"; Filename: "{app}\PlasmaControlUB.exe"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a desktop icon"; GroupDescription: "Additional icons:"

[Run]
Filename: "{app}\PlasmaControlUB.exe"; Description: "Launch Plasma Control UB"; Flags: nowait postinstall skipifsilent
