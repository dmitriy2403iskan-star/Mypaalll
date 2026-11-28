' MyPal: start the bot in background and open the panel in the browser
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
data = sh.ExpandEnvironmentStrings("%APPDATA%") & "\MyPal"
If Not fso.FolderExists(data) Then fso.CreateFolder(data)
sh.Environment("PROCESS")("DATA_DIR") = data
sh.CurrentDirectory = dir & "\app"
' already running? then only open the panel
running = False
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
For Each p In wmi.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name='node.exe'")
  If Not IsNull(p.CommandLine) Then
    If InStr(1, p.CommandLine, dir, 1) > 0 Then running = True
  End If
Next
If Not running Then
  sh.Run """" & dir & "\node\node.exe"" --no-warnings=ExperimentalWarning src\index.js", 0, False
  WScript.Sleep 3500
End If
sh.Run "http://localhost:3000"
