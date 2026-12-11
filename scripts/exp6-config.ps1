param(
    [Parameter(Mandatory)][ValidateSet('claude', 'codex', 'agy')][string]$Agent,
    [Parameter(Mandatory)][string]$Model,
    [Parameter(Mandatory)][string]$Effort,
    [string]$Session,
    [string]$Records = $HOME
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$effortId = @{ claude = 'effort'; codex = 'reasoning_effort'; agy = 'thought_level' }[$Agent]
$command = @{ claude = @('npx', '-y', '@agentclientprotocol/claude-agent-acp'); codex = @('npx', '-y', '@agentclientprotocol/codex-acp'); agy = @('agy', 'acp') }[$Agent]
function Fail($msg) { throw "[$Agent] $msg" }
function One($items, $what) {
    $items = @($items)
    if ($items.Count -ne 1) { Fail "expected 1 $what, found $($items.Count)" }
    $items[0]
}
function CheckSessionId([string]$id) {
    if ($id -cnotmatch '^[A-Za-z0-9-]+$') { Fail "invalid session id: $id" }
}

if ($Session) {
    CheckSessionId $Session
} else {
    $dir = (New-Item -ItemType Directory -Force ".tmp/exp6-$Agent").FullName
    $exe = (Resolve-Path 'core/target/debug/examples/config_probe.exe').Path
    $out = & $exe $dir --set "model=$Model" --set "$effortId=$Effort" -- @command 2> "$dir.err"
    if ($LASTEXITCODE -ne 0) { Fail "config_probe exited with $LASTEXITCODE" }
    $Session = (One ($out | Select-String -CaseSensitive '^SESSION (\S+)$') 'SESSION line').Matches[0].Groups[1].Value
    CheckSessionId $Session
}
Write-Host "[$Agent] session $Session, set model=$Model $effortId=$Effort"

switch ($Agent) {
    'claude' {
        $file = One (Get-ChildItem -LiteralPath "$Records/.claude/projects" -Recurse -File -Filter "$Session.jsonl") 'claude transcript'
        $lines = Get-Content -LiteralPath $file.FullName | ForEach-Object { $_ | ConvertFrom-Json -Depth 100 }
        $requests = @($lines | Where-Object type -ceq 'api-request')
        $replies = @($lines | Where-Object type -ceq 'assistant')
        if (-not $requests -or -not $replies) { Fail "transcript has $($requests.Count) api-request and $($replies.Count) assistant records" }
        foreach ($r in $requests) {
            Write-Host "  api-request model=$($r.params.model) effort=$($r.params.output_config.effort)"
            if ($r.params.model -cne $Model -or $r.params.output_config.effort -cne $Effort) { Fail 'api-request does not carry the set model and effort' }
        }
        foreach ($r in $replies) {
            Write-Host "  reply model=$($r.message.model)"
            if ($r.message.model -cne $Model) { Fail 'API reply came from another model' }
        }
    }
    'codex' {
        $file = One (Get-ChildItem -LiteralPath "$Records/.codex/sessions" -Recurse -File -Filter "rollout-*-$Session.jsonl") 'codex rollout'
        $lines = Get-Content -LiteralPath $file.FullName | ForEach-Object { $_ | ConvertFrom-Json -Depth 100 }
        $turns = @($lines | Where-Object type -ceq 'turn_context')
        $updates = @($lines | Where-Object { $_.type -ceq 'response_item' -and $_.payload.type -ceq 'configuration_update' -and $_.payload.reasoning })
        if (-not $turns -or -not $updates) { Fail "rollout has $($turns.Count) turn_context and $($updates.Count) reasoning configuration_update records" }
        foreach ($t in $turns) {
            $id = $t.payload.turn_id
            if ($id -isnot [string] -or -not $id.Trim()) { Fail 'turn_context missing turn_id' }
            $reply = @($lines | Where-Object { $_.type -ceq 'response_item' -and $_.payload.type -ceq 'message' -and $_.payload.role -ceq 'assistant' -and $_.payload.status -ceq 'completed' -and $_.payload.internal_chat_message_metadata_passthrough.turn_id -ceq $id })
            $usage = @($lines | Where-Object { $_.type -ceq 'token_usage_record' -and $_.payload.turn_id -ceq $id -and $_.payload.usage.output_tokens -gt 0 })
            $done = @($lines | Where-Object { $_.type -ceq 'event_msg' -and $_.payload.type -ceq 'task_complete' -and $_.payload.turn_id -ceq $id })
            Write-Host "  turn $id model=$($t.payload.model) effort=$($t.payload.effort) replies=$($reply.Count) usage=$($usage.Count) complete=$($done.Count)"
            if ($t.payload.model -cne $Model -or $t.payload.effort -cne $Effort) { Fail 'turn ran with another model or effort' }
            if (-not $reply -or -not $usage -or -not $done) { Fail "turn $id has no completed assistant reply, output tokens or task_complete" }
        }
        foreach ($u in $updates) {
            Write-Host "  configuration_update reasoning.effort=$($u.payload.reasoning.effort)"
            if ($u.payload.reasoning.effort -cne $Effort) { Fail 'request carried another reasoning effort' }
        }
    }
    'agy' {
        $base = "$Records/.gemini/antigravity-cli"
        $switches = @(Get-ChildItem -LiteralPath "$base/log" -File -Filter '*.log' | ForEach-Object { Select-String -LiteralPath $_.FullName -CaseSensitive -Pattern "Switching model in session $([regex]::Escape($Session)) to: (.+) \(enum: (\S+)\)$" })
        if (-not $switches) { Fail 'no model switch logged for this session' }
        $logFiles = @($switches | Select-Object -ExpandProperty Path -Unique)
        if ($logFiles.Count -ne 1) { Fail "session switches span $($logFiles.Count) log files" }
        $switch = $switches[-1]
        $name, $enum = $switch.Matches[0].Groups[1].Value, $switch.Matches[0].Groups[2].Value
        Write-Host "  last switch: $name ($enum)"
        if ($name -notmatch "\($([regex]::Escape($Effort))\)$") { Fail "last switch is $name, not effort $Effort" }
        $expectedRequest = "$Model-$Effort"
        $rows = @(python -I (Join-Path $PSScriptRoot 'exp6-agy.py') (Resolve-Path -LiteralPath "$base/conversations/$Session.db").Path)
        if ($LASTEXITCODE -ne 0) { Fail "exp6-agy.py exited with $LASTEXITCODE" }
        if (-not $rows) { Fail 'conversation has no gen_metadata rows' }
        foreach ($row in $rows) {
            $idx, $request, $used, $rowEnum, $label = $row -split "`t"
            Write-Host "  gen_metadata $idx request=$request model=$used enum=$rowEnum label=$label"
            if ($request -cne $expectedRequest -or $used -cne $Model -or $rowEnum -cne $enum -or $label -cne $name) { Fail "generation $idx did not run on $Model / $expectedRequest ($name, $enum)" }
        }
    }
}
Write-Host "[$Agent] PASS"
