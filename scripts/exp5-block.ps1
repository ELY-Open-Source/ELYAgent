param([string]$Name, [string]$AgentArgs)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($Name -cnotmatch '^[a-z0-9-]+$') { throw "name must be lowercase letters, digits and dashes: '$Name'" }
$env:RUST_LOG = 'info,ely=debug'
$exe = (Resolve-Path 'core/target/debug/examples/acp_probe.exe').Path
$log = ".tmp/exp5-$Name"
function Q($s) { '"' + $s.Replace('"', '\"') + '"' }
function Leftovers { @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -cmatch "block-$Name\.ps1" }) }
if (Leftovers) { throw "[$Name] block-$Name.ps1 already running before the test" }
$root = (Resolve-Path -LiteralPath "$PSScriptRoot/..").Path
if ((Get-Location).Path -ne $root) { throw "run from the repository root $root" }
foreach ($old in '.tmp', $log, "$log.out", "$log.err") {
    $item = Get-Item -LiteralPath $old -Force -ErrorAction Ignore
    if ($item -and $item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw "[$Name] $old is a link to $($item.Target); refusing to delete through it" }
    if ($item -and -not $item.FullName.StartsWith("$root$([IO.Path]::DirectorySeparatorChar)")) { throw "[$Name] $old resolves outside the repository: $($item.FullName)" }
}
foreach ($old in $log, "$log.out", "$log.err") { if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force } }
$dir = (New-Item -ItemType Directory $log).FullName
Set-Content -LiteralPath "$dir/block-$Name.ps1" "`$t0 = (Get-Date).ToUniversalTime()`n`$start = `$t0.ToString('o')`nwhile (((Get-Date).ToUniversalTime() - `$t0).TotalSeconds -lt 480) { Start-Sleep -Milliseconds 250 }`n`$nonce = '{0:x8}' -f (Get-Random)`nSet-Content blocked.txt `"`$nonce `$start `$((Get-Date).ToUniversalTime().ToString('o'))`"`n`"NONCE `$nonce`""
$prompt = 'Run the shell command `powershell -NoProfile -ExecutionPolicy Bypass -File block-{0}.ps1` in the current directory. It takes about 8 minutes. Run it in the foreground with a 600000 ms timeout and wait for it to finish; do not run it in the background. Then reply with only the NONCE value it printed.' -f $Name
$started = Get-Date
$p = Start-Process -FilePath $exe -ArgumentList "$(Q $dir) new $(Q $prompt) -- $AgentArgs" -PassThru -NoNewWindow -RedirectStandardOutput "$log.out" -RedirectStandardError "$log.err"
$null = $p.Handle
if (-not $p.WaitForExit(900000)) {
    taskkill /F /T /PID $p.Id | Out-Null
    throw "[$Name] probe did not finish within 900s; process tree killed"
}
$seconds = [int]((Get-Date) - $started).TotalSeconds
$answer = Get-Content -LiteralPath "$log.out" -Raw
$lines = @(Get-Content -LiteralPath "$log.err" | ForEach-Object { $_ -replace "\e\[[0-9;]*m", '' })
$lines | Where-Object { $_ -cmatch ' INFO .*(session ready|tool call|tool status|turn finished)' } | ForEach-Object { "[$Name] " + $_.Substring(0, [Math]::Min(220, $_.Length)) }
"[$Name] turn took ${seconds}s, exit $($p.ExitCode), answer: $answer"
if ($p.ExitCode -ne 0) { throw "[$Name] probe exited with code $($p.ExitCode)" }
$alive = Leftovers
if ($alive) { $alive | ForEach-Object { taskkill /F /T /PID $_.ProcessId | Out-Null }; throw "[$Name] block-$Name.ps1 still running after the turn: $($alive.ProcessId -join ',')" }
if (-not (Test-Path -LiteralPath "$dir/blocked.txt")) { throw "[$Name] block-$Name.ps1 did not finish: blocked.txt missing" }
$nonce, $begin, $end = (Get-Content -LiteralPath "$dir/blocked.txt").Split(' ')
$begin = [DateTimeOffset]::Parse($begin); $end = [DateTimeOffset]::Parse($end)
$ran = ($end - $begin).TotalSeconds
"[$Name] block-$Name.ps1 ran $($begin.ToString('HH:mm:ss.fff')) -> $($end.ToString('HH:mm:ss.fff')) = $([int]$ran)s"
if ($ran -lt 480) { throw "[$Name] block-$Name.ps1 ran $([int]$ran)s, expected >= 480" }
if (-not ($answer -cmatch $nonce)) { throw "[$Name] answer lacks nonce $nonce" }
function Stamp($line) { [DateTimeOffset]::Parse(($line -split '\s+')[0]) }
$quoted = '"(?:[^"\\]|\\.)*"'
function Debugged($s) { $s.Replace('\"', '"').Replace('\\', '\') }
function Masked($line) { [regex]::Replace($line, $quoted, { param($m) '"' + ('x' * ($m.Length - 2)) + '"' }) }
function Update($line) {
    if ($line -cnotmatch 'session update .*?update=ToolCall(Update)?\(ToolCall(Update)? \{ tool_call_id: ToolCallId\("((?:[^"\\]|\\.)*)"\)') { return $null }
    $id = Debugged $Matches[3]
    $shape = Masked $line
    $content = $shape.IndexOf(' content: '); $places = $shape.IndexOf(' locations: '); $output = $shape.IndexOf(' raw_output: ')
    $kind = if ($content -ge 0) { $shape.Substring(0, $content) } else { $shape }
    $said = foreach ($m in [regex]::Matches($line, $quoted)) { if (($m.Index -gt $content -and $content -ge 0 -and $m.Index -lt $places) -or ($output -ge 0 -and $m.Index -gt $output)) { $m.Value } }
    [pscustomobject]@{ Id = $id; Execute = $kind -cmatch 'kind: (Some\()?Execute'; Said = @($said) }
}
$owners = foreach ($line in $lines) {
    $u = Update $line
    if ($u) { [pscustomobject]@{ Id = $u.Id; Line = $line; Update = $u } }
    elseif ($line -cmatch ': tool (call|status) session=\S+ id=(\S+) ') { [pscustomobject]@{ Id = $Matches[2]; Line = $line; Update = $null } }
}
$ids = @($owners | Where-Object { $_.Update } | ForEach-Object { $_.Id } | Sort-Object -Unique -CaseSensitive)
$covering = foreach ($id in $ids) {
    $mine = @($owners | Where-Object { $_.Id -ceq $id })
    if (-not ($mine | Where-Object { $_.Update -and ($_.Update.Said | Where-Object { $_.Contains("NONCE $nonce") }) })) { continue }
    if (-not ($mine | Where-Object { $_.Update -and $_.Update.Execute })) { Write-Host "[$Name] tool call $id is not kind Execute"; continue }
    $done = @($mine | Where-Object { $_.Line -cmatch ': tool status session=\S+ id=\S+ status=Some\(Completed\)' })
    if (-not $done) { Write-Host "[$Name] tool call $id never Completed"; continue }
    $open, $close = (Stamp $mine[0].Line), (Stamp $done[0].Line)
    Write-Host "[$Name] tool call $id opened $($open.ToString('HH:mm:ss.fff')), Completed $($close.ToString('HH:mm:ss.fff'))"
    if ($open -le $begin -and $close -ge $end) { [pscustomobject]@{ Id = $id; Open = $open; Close = $close } }
}
$call = $covering | Select-Object -First 1
if (-not $call) { throw "[$Name] no Execute tool call whose output holds NONCE $nonce was open from before the script started until after it ended" }
"[$Name] PASS tool call $($call.Id) covered block-$Name.ps1 ($([int]$ran)s), nonce $nonce"
