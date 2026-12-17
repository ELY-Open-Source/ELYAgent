param(
    [string]$Version = "",
    [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$NshJson = Get-Content (Join-Path $Root "app\nsh.json") -Raw | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($Version)) {
    $Version = $NshJson.version
}
$Version = $Version.TrimStart("v")
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path $Root "dist"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path

function Resolve-Makensis {
    if ($env:MAKENSIS -and (Test-Path $env:MAKENSIS)) { return $env:MAKENSIS }
    $cmd = Get-Command makensis.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($p in @(
        "C:\Program Files (x86)\NSIS\makensis.exe",
        "C:\Program Files\NSIS\makensis.exe"
    )) {
        if (Test-Path $p) { return $p }
    }
    throw "makensis.exe not found; install NSIS or set MAKENSIS"
}

$Makensis = Resolve-Makensis
Write-Host "Building Ely $Version for Windows (x64)..."

# 1. Build ely Core (release)
Push-Location (Join-Path $Root "core")
try {
    cargo build --release --bin ely
    if ($LASTEXITCODE -ne 0) { throw "cargo build core failed ($LASTEXITCODE)" }
    $Meta = cargo metadata --no-deps --format-version 1 | ConvertFrom-Json
    $CoreExe = Join-Path $Meta.target_directory "release\ely.exe"
    if (-not (Test-Path $CoreExe)) { throw "ely.exe not found at $CoreExe" }
} finally {
    Pop-Location
}

# 2. Build ely-tailnet helper (release)
$TailnetExe = Join-Path $Root ".tmp\build-win\ely-tailnet.exe"
New-Item -ItemType Directory -Force -Path (Split-Path $TailnetExe) | Out-Null
Push-Location (Join-Path $Root "tailnet")
try {
    go build -trimpath -ldflags="-s -w" -o $TailnetExe .
    if ($LASTEXITCODE -ne 0) { throw "go build tailnet failed ($LASTEXITCODE)" }
} finally {
    Pop-Location
}

# 3. Package desktop app with NSH
Push-Location (Join-Path $Root "app")
try {
    nsh package --target windows --app-version $Version .
    if ($LASTEXITCODE -ne 0) { throw "nsh package --target windows failed ($LASTEXITCODE)" }
} finally {
    Pop-Location
}

$AppOut = Join-Path $Root "app\.nsh\out\Ely"
if (-not (Test-Path (Join-Path $AppOut "Ely.exe"))) {
    throw "Ely.exe missing in $AppOut"
}

# 4. Stage Ely.exe + nsh/ and keep Core + tailnet in core/ so case-insensitive NTFS never overwrites Ely.exe.
$StageRoot = Join-Path $Root ".tmp\stage-windows"
$Stage = Join-Path $StageRoot "Ely"
if (Test-Path $StageRoot) { Remove-Item -Recurse -Force $StageRoot }
New-Item -ItemType Directory -Force -Path (Join-Path $Stage "core") | Out-Null
Copy-Item -Recurse -Force (Join-Path $AppOut "*") $Stage
Copy-Item -Force $CoreExe (Join-Path $Stage "core\ely.exe")
Copy-Item -Force $TailnetExe (Join-Path $Stage "core\ely-tailnet.exe")
Set-Content -Path (Join-Path $Stage ".ely-installed") -Value $Version -Encoding ASCII

# 5. Prebuild Uninstall.exe into the stage: in-app updates replace the install directory with the update archive, which must carry it.
$Nsi = Join-Path $PSScriptRoot "installer.nsi"
$Uninstaller = Join-Path $Stage "Uninstall.exe"
$Writer = Join-Path $StageRoot "write-uninstaller.exe"
& $Makensis /V2 /INPUTCHARSET UTF8 /DINNER "/DVERSION=$Version" "/DSTAGE=$Stage" "/DOUTFILE=$Writer" "/DUNINSTALLER=$Uninstaller" $Nsi
if ($LASTEXITCODE -ne 0) { throw "makensis (uninstaller writer) failed ($LASTEXITCODE)" }
$Run = Start-Process -FilePath $Writer -Wait -PassThru
if ($Run.ExitCode -ne 0 -or -not (Test-Path $Uninstaller)) { throw "writing Uninstall.exe failed (exit $($Run.ExitCode))" }
Remove-Item -Force $Writer

# 6. Update archive for nsh/updater: one Ely/ directory with everything the installer puts in the install directory.
$Archive = Join-Path $OutDir "Ely-$Version-windows-x86_64.zip"
if (Test-Path $Archive) { Remove-Item -Force $Archive }
& "$env:SystemRoot\System32\tar.exe" -a -c -f $Archive -C $StageRoot Ely
if ($LASTEXITCODE -ne 0) { throw "tar (update archive) failed ($LASTEXITCODE)" }

# 7. Build graphical single-file NSIS setup installer
$Installer = Join-Path $OutDir "Ely-$Version-windows-x64-setup.exe"
if (Test-Path $Installer) { Remove-Item -Force $Installer }
& $Makensis /V2 /INPUTCHARSET UTF8 "/DVERSION=$Version" "/DSTAGE=$Stage" "/DOUTFILE=$Installer" $Nsi
if ($LASTEXITCODE -ne 0) { throw "makensis failed ($LASTEXITCODE)" }

Write-Host "Created installer: $Installer and update archive: $Archive"
Get-Item $Installer, $Archive | Select-Object Name, Length, FullName
