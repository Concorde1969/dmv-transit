<#
.SYNOPSIS
  Download the server's service logs from dmvtransit.com to this PC: what the web app,
  the MCP server, the data-refresh scheduler and the Caddy web server wrote, one file
  each, plus a file of just the errors and warnings.

.DESCRIPTION
  Runs `docker compose logs` on the server and saves the results in the server-logs
  folder of the project (git-ignored - the logs record visitor activity; keep them
  private). Prints, for each service, how many lines it wrote and how many are errors or
  warnings, and when its container started.

  How far back the logs go: Docker keeps each container's log only until the container
  is replaced, and every deploy (update.sh) replaces app, mcp and scheduler - so theirs
  start at the last deploy. Each is also capped at about 30 MB (docker-compose.yml).
  Caddy isn't replaced by deploys, so its log goes back further.

  app-*.log        the website and its assistant (trip searches, chat, errors)
  mcp-*.log        the public MCP server at dmvtransit.com/mcp (tool calls, errors)
  scheduler-*.log  feed downloads, database rebuilds, alert refreshes
  caddy-*.log      the web server's access log, one JSON line per request (visitor
                   addresses masked to their network)
  errors-*.log     every line from those that looks like an error or warning,
                   prefixed with its service

.PARAMETER Hours
  How many hours back to download (default 24). Ignored when -Since is given.

.PARAMETER Since
  Start time, local: YYYY-MM-DD or "YYYY-MM-DD HH:MM".

.PARAMETER Service
  Which services (default: app, mcp, scheduler, caddy).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File deploy\lightsail\download-logs.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File deploy\lightsail\download-logs.ps1 -Hours 2 -Service mcp
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File deploy\lightsail\download-logs.ps1 -Since "2026-12-15 08:00"
#>
param(
    [int]$Hours = 24,
    [string]$Since,
    [ValidateSet('app', 'mcp', 'scheduler', 'caddy')]
    [string[]]$Service = @('app', 'mcp', 'scheduler', 'caddy')
)

. (Join-Path $PSScriptRoot 'common.ps1')

# The server's clock is UTC: send the start as a UTC timestamp.
if ($Since) {
    $start = [datetime]::MinValue
    $formats = [string[]]@('yyyy-MM-dd', 'yyyy-MM-dd HH:mm')
    if (-not [datetime]::TryParseExact($Since, $formats, $null, 'AssumeLocal', [ref]$start)) {
        throw "-Since must look like 2026-12-15 or `"2026-12-15 08:00`" (got '$Since')."
    }
} else {
    $start = (Get-Date).AddHours(-$Hours)
}
$sinceUtc = $start.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$label = $start.ToString('yyyy-MM-dd_HHmm') + '_to_' + (Get-Date).ToString('yyyy-MM-dd_HHmm')

$outDir = Join-Path $RepoRoot 'server-logs'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$stamp = [guid]::NewGuid().ToString('N').Substring(0, 8)
$remote = "/tmp/logs-$stamp"

# What counts as an error or warning: Python tracebacks and log levels, and Caddy's
# error/warn lines and server errors (5xx). Caddy's "aborting with incomplete response"
# is mostly a visitor leaving mid-download (map tiles, chat streams).
$problem = 'Traceback|Exception|\bERROR\b|\bCRITICAL\b|\bWARNING\b|"level":"(error|warn)"|"status": ?5\d\d\b'

$session = New-SshSession
try {
    # No double quotes in remote commands (see remote.ps1).
    $cmd = "cd $RemoteDir && umask 077"
    foreach ($s in $Service) {
        $cmd += " && docker compose logs --no-color --no-log-prefix --timestamps --since $sinceUtc $s > $remote-$s.log 2>&1"
    }
    Write-Host "Containers:"
    $code = Invoke-Remote $session ($cmd + " && docker compose ps --all --format {{.Service}}:{{.Status}}")
    if ($code -ne 0) { throw "Reading the logs on the server failed (exit $code)." }

    $errors = New-Object System.Collections.Generic.List[string]
    $summary = foreach ($s in $Service) {
        $local = Join-Path $outDir "$s-$label.log"
        Copy-FromRemote $session "$remote-$s.log" $local
        $lines = @(Get-Content -LiteralPath $local -Encoding UTF8)
        $bad = @($lines | Where-Object { $_ -match $problem })
        foreach ($line in $bad) { $errors.Add("[$s] $line") }
        $first = ($lines | Select-Object -First 1)
        [pscustomobject]@{
            Service  = $s
            Lines    = $lines.Count
            Problems = $bad.Count
            From     = if ($first) { ($first -split ' ', 2)[0] } else { '(nothing in this period)' }
            File     = $local
        }
    }
    $errFile = Join-Path $outDir "errors-$label.log"
    $utf8 = New-Object Text.UTF8Encoding $false
    [IO.File]::WriteAllLines($errFile, [string[]]$errors, $utf8)

    Write-Host ""
    $summary | Format-Table Service, Lines, Problems, From -AutoSize | Out-Host
    Write-Host "Saved to $outDir"
    Write-Host "Errors and warnings: $errFile ($($errors.Count) lines)"
    Write-Host "'From' is the first line's time (UTC); app, mcp and scheduler start at the last deploy."
} finally {
    if ($session) { Invoke-Remote $session "rm -f $remote-*" | Out-Null }
    Remove-SshSession $session
}
