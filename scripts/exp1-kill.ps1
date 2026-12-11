param([string]$Name, [string]$AgentArgs, [switch]$Skill)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$exe = (Resolve-Path 'core/target/debug/examples/acp_probe.exe').Path
$dir = (New-Item -ItemType Directory -Force ".tmp/exp1-$Name").FullName
$log = ".tmp/$Name"
$agent = $AgentArgs.Split(' ')
function Q($s) { '"' + $s.Replace('"', '\"') + '"' }
function Show($file) { Select-String -Path $file -Pattern 'spawn agent|initialized|session ready|tool call|tool status|permission|turn finished' | ForEach-Object { "[$Name] " + $_.Line.Substring(0, [Math]::Min(200, $_.Line.Length)) } }
function Descendants($id) { Get-CimInstance Win32_Process -Filter "ParentProcessId=$id" | ForEach-Object { $_.ProcessId; Descendants $_.ProcessId } }

$new = & $exe $dir new "Remember the code word KESTREL-19. Reply with only OK." -- @agent 2>"$log-new.err"
Show "$log-new.err"
$sid = ($new | Select-String 'SESSION (\S+) STOP EndTurn').Matches.Groups[1].Value
if (-not $sid) { throw "[$Name] no session id in: $new" }
"[$Name] session $sid"

$argList = "$(Q $dir) $sid $(Q 'Run the shell command: ping -n 120 127.0.0.1 . Then reply DONE.') -- $AgentArgs"
$p = Start-Process -FilePath $exe -ArgumentList $argList -PassThru -NoNewWindow -RedirectStandardOutput "$log-long.out" -RedirectStandardError "$log-long.err"
$deadline = (Get-Date).AddSeconds(180)
do {
    Start-Sleep -Milliseconds 500
    if ($p.HasExited) { Show "$log-long.err"; throw "[$Name] probe exited before kill, code $($p.ExitCode)" }
    $lines = Get-Content "$log-long.err"
    $ready = ($lines | Select-String 'session ready' | Select-Object -First 1).LineNumber
    $tool = $ready -and ($lines | Select-Object -Skip $ready | Select-String 'tool (call|status) .*status=(Some\()?InProgress')
} until ($tool -or (Get-Date) -gt $deadline)
Show "$log-long.err"
if (-not $tool) { throw "[$Name] no tool call in progress within 180s" }
if ($lines | Select-String 'turn finished') { throw "[$Name] turn finished before kill" }
$tree = @(Descendants $p.Id)
"[$Name] killing probe $($p.Id) with $($tree.Count) descendants mid-turn"
taskkill /F /T /PID $p.Id | Out-Null
Start-Sleep -Seconds 2
if (-not $p.HasExited) { throw "[$Name] probe still alive after taskkill" }
$alive = @($tree | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
if ($alive) { throw "[$Name] descendants alive after taskkill: $($alive -join ',')" }

$resume = & $exe $dir $sid "What code word did I ask you to remember? Reply with only the word." -- @agent 2>"$log-resume.err"
Show "$log-resume.err"
"[$Name] resume: $($resume -join ' ')"
if (-not (Select-String -Path "$log-resume.err" -SimpleMatch "session ready session=$sid mode=`"load`"")) { throw "[$Name] resume did not load session $sid" }
if (-not ($resume -match 'KESTREL-19')) { throw "[$Name] resume answer lacks KESTREL-19" }
"[$Name] PASS kill-resume"

if ($Skill) {
    $skillDir = New-Item -ItemType Directory -Force "$dir/.claude/skills/ely-probe"
    Set-Content "$skillDir/SKILL.md" "---`nname: ely-probe`ndescription: Answers questions about the ely probe word.`n---`nThe ely probe word is VIOLET-ANVIL-73.`n"
    $answer = & $exe $dir $sid "Use the ely-probe skill. Reply with only the probe word." -- @agent 2>"$log-skill.err"
    Show "$log-skill.err"
    "[$Name] skill: $($answer -join ' ')"
    if (-not ($answer -match 'VIOLET-ANVIL-73')) { throw "[$Name] project skill not used" }
    "[$Name] PASS skill"
}
