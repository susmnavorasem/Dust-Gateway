' Launches watchdog.ps1 hidden, resolving the path relative to this
' script's own location (no hardcoded absolute path).
Set fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
watchdogPath = fso.BuildPath(scriptDir, "watchdog.ps1")
WshShell.Run "powershell.exe -NoProfile -WindowStyle Hidden -File """ & watchdogPath & """", 0, False
