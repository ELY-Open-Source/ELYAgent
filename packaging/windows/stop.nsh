; Defines ${un}StopInstalled: stops Ely, Core and tailnet running inside $INSTDIR and waits until they exit; CIM reads 64-bit paths that Get-Process hides from a 32-bit installer.
!macro StopInstalledFn un
Function ${un}StopInstalled
  System::Call 'Kernel32::SetEnvironmentVariable(t "ELY_STOP_DIR", t "$INSTDIR")'
  retry:
  nsExec::ExecToStack `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$ErrorActionPreference = 'Stop'; $$d = [System.IO.Path]::GetFullPath($$env:ELY_STOP_DIR).TrimEnd([char]92) + [char]92; $$mine = { @(Get-CimInstance Win32_Process | Where-Object { $$_.Name -in 'Ely.exe', 'ely-tailnet.exe' -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [System.StringComparison]::OrdinalIgnoreCase) }) }; foreach ($$p in & $$mine) { 'Stopping ' + $$p.ExecutablePath; Stop-Process -Id $$p.ProcessId -Force -ErrorAction SilentlyContinue }; $$end = (Get-Date).AddSeconds(5); while (@(& $$mine).Count -and (Get-Date) -lt $$end) { Start-Sleep -Milliseconds 200 }; $$left = @(& $$mine); if ($$left.Count) { 'Still running: ' + ($$left.ExecutablePath -join ', '); exit 2 }"`
  Pop $0
  Pop $1
  DetailPrint "Stop running Ely (exit $0): $1"
  ${If} $0 != 0
    MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "${STOP_FAILED}" /SD IDCANCEL IDRETRY retry
    SetErrorLevel 3
    Abort
  ${EndIf}
FunctionEnd
!macroend
