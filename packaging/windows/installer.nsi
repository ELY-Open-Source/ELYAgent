; Graphical per-user installer for Ely on Windows (bundles Ely GUI, core\ely.exe, and core\ely-tailnet.exe).
Unicode true
ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

!ifndef VERSION
  !error "pass -DVERSION=x.y.z"
!endif
!ifndef STAGE
  !error "pass -DSTAGE=<staged Ely directory>"
!endif
!ifndef OUTFILE
  !error "pass -DOUTFILE=<installer exe path>"
!endif

!define APP_NAME "Ely"
!define PUBLISHER "ELY Open Source"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Ely"
!define MARKER ".ely-installed"

Name "${APP_NAME} ${VERSION}"
OutFile "${OUTFILE}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\Ely"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
SetCompressor /SOLID lzma
ShowInstDetails nevershow
ShowUninstDetails nevershow

!define MUI_ICON "${STAGE}\nsh\icon.ico"
!define MUI_UNICON "${STAGE}\nsh\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\Ely.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Launch ${APP_NAME}"

!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE VerifySafeDirPage
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

; Checks whether $0 is missing/empty or already an Ely installation (returns "ok" or "occupied" in $0; fails closed on any Win32 I/O/access error).
Function CheckDirSafe
  ${If} ${FileExists} "$0\${MARKER}"
    StrCpy $0 "ok"
    Return
  ${EndIf}
  ; Inspect attributes via Win32 API: only FILE_NOT_FOUND (2) / PATH_NOT_FOUND (3) count as missing; unreadable paths fail closed.
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r1 ? e'
  Pop $2
  ${If} $1 == -1
    ${If} $2 == 2
    ${OrIf} $2 == 3
      StrCpy $0 "ok"
    ${Else}
      StrCpy $0 "occupied"
    ${EndIf}
    Return
  ${EndIf}
  ; PathIsDirectoryEmptyW returns non-zero ONLY when $0 is an accessible, genuinely empty directory.
  System::Call 'shlwapi::PathIsDirectoryEmptyW(w r0) i .r3'
  ${If} $3 != 0
    StrCpy $0 "ok"
  ${Else}
    StrCpy $0 "occupied"
  ${EndIf}
FunctionEnd

; Guarantees $INSTDIR is either empty/missing or an existing Ely install (tries appending \Ely once, else rejects).
Function EnsureSafeInstallDir
  StrCpy $0 "$INSTDIR"
  Call CheckDirSafe
  ${If} $0 == "ok"
    Return
  ${EndIf}
  StrCpy $0 "$INSTDIR\Ely"
  Call CheckDirSafe
  ${If} $0 == "ok"
    StrCpy $INSTDIR "$INSTDIR\Ely"
    Return
  ${EndIf}
  StrCpy $0 "blocked"
FunctionEnd

Function VerifySafeDirPage
  Call EnsureSafeInstallDir
  ${If} $0 == "blocked"
    MessageBox MB_ICONSTOP|MB_OK "Selected folder already contains non-Ely files. Please choose an empty folder."
    Abort
  ${EndIf}
FunctionEnd

; Stop only Ely / Core / tailnet processes running inside $INSTDIR so other installations or dev Cores are untouched.
!macro StopInstalled dir
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "& { param($$p) $$d = [System.IO.Path]::GetFullPath($$p).TrimEnd([char]92) + [char]92; Get-Process Ely,ely,ely-tailnet -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$d, [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force }" "${dir}"'
  Pop $0
  Pop $1
  Sleep 400
!macroend

Section "Ely" SecMain
  SectionIn RO
  ; Re-check here as well so silent installs (/S) never overwrite unrelated folders.
  Call EnsureSafeInstallDir
  ${If} $0 == "blocked"
    SetErrorLevel 2
    Abort "Target directory is not empty and is not an existing Ely installation."
  ${EndIf}

  !insertmacro StopInstalled "$INSTDIR"

  SetOutPath "$INSTDIR"
  ${If} ${FileExists} "$INSTDIR\${MARKER}"
    RMDir /r "$INSTDIR\nsh"
    Delete "$INSTDIR\core\ely.exe"
    Delete "$INSTDIR\core\ely-tailnet.exe"
    RMDir "$INSTDIR\core"
  ${EndIf}
  File /r "${STAGE}\*.*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateShortCut "$SMPROGRAMS\${APP_NAME}.lnk" "$INSTDIR\Ely.exe" "" "$INSTDIR\nsh\icon.ico" 0
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\Ely.exe" "" "$INSTDIR\nsh\icon.ico" 0

  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\Ely.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1

  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" "$0"
SectionEnd

Section "Uninstall"
  !insertmacro StopInstalled "$INSTDIR"

  Delete "$SMPROGRAMS\${APP_NAME}.lnk"
  Delete "$DESKTOP\${APP_NAME}.lnk"

  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Ely"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "dev.ely.agent"
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\dev.ely.agent"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"

  ${If} ${FileExists} "$INSTDIR\${MARKER}"
    RMDir /r "$INSTDIR\nsh"
    Delete "$INSTDIR\core\ely.exe"
    Delete "$INSTDIR\core\ely-tailnet.exe"
    RMDir "$INSTDIR\core"
    Delete "$INSTDIR\Ely.exe"
    Delete "$INSTDIR\${MARKER}"
  ${EndIf}
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
