# film-log 自动同步包装器（供计划任务调用）
# 行为: 运行 auto_sync.js；成功 → 清除重试任务；失败 → 安排 retryHours 小时后再次运行本脚本（链式重试直到成功）。
# 安装每周任务: powershell -ExecutionPolicy Bypass -File tools\install_schedule.ps1
$repo = Split-Path -Parent $PSScriptRoot   # tools/ 的上级 = 仓库根
$cfgPath = Join-Path $PSScriptRoot 'auto_sync.config.json'
$logDir = Join-Path $repo 'data'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir 'auto_sync_last.log'

$rh = 18
try {
    $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
    if ($cfg.retryHours) { $rh = [int]$cfg.retryHours }
} catch {
    "配置读取失败: $($_.Exception.Message)" | Out-File $log -Encoding utf8
}

"=== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') 开始运行 ===" | Out-File $log -Encoding utf8 -Append
# node 输出为 UTF-8，PS5 默认按 OEM(GBK) 解码管道 → 临时切换控制台编码避免日志乱码
$prevEnc = [Console]::OutputEncoding
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
& node (Join-Path $PSScriptRoot 'auto_sync.js') $repo 2>&1 | Out-File $log -Encoding utf8 -Append
[Console]::OutputEncoding = $prevEnc
$code = $LASTEXITCODE
"=== 结束 exit=$code ===" | Out-File $log -Encoding utf8 -Append

$taskRetry = 'FilmLogAutoSyncRetry'
if ($code -eq 0) {
    $null = & schtasks.exe /delete /tn $taskRetry /f 2>&1
    # 同步并 push 成功后同步 Trae「我的站点」；失败仅告警，不影响已发布数据与 GitHub Pages
    # 计划任务不在 Trae 运行时中启动，需补上 CLI 需要的运行时环境变量（见 config.trae.runtime）
    try {
        $tc = Get-Content $cfgPath -Raw | ConvertFrom-Json
        if ($tc.trae -and $tc.trae.runtime) {
            foreach ($p in $tc.trae.runtime.PSObject.Properties) {
                if ($p.Value) { [Environment]::SetEnvironmentVariable($p.Name, [string]$p.Value, 'Process') }
            }
        }
    } catch { "运行时环境变量读取失败: $($_.Exception.Message)" | Out-File $log -Encoding utf8 -Append }
    "--- Trae 站点部署 ---" | Out-File $log -Encoding utf8 -Append
    # 仅在站点版本有变化时部署（避免无数据变更也每天新建部署）；上次部署失败会在下次运行补部署
    $stateFile = Join-Path $logDir 'deploy_state.json'
    $curVer = ''
    try { $curVer = (Get-Content (Join-Path $repo 'build.json') -Raw | ConvertFrom-Json).build } catch { }
    $lastVer = ''
    try { if (Test-Path $stateFile) { $lastVer = (Get-Content $stateFile -Raw | ConvertFrom-Json).deployedBuild } } catch { }
    if ($curVer -and $curVer -eq $lastVer) {
        "版本未变化（$curVer），跳过 Trae 部署。" | Out-File $log -Encoding utf8 -Append
        exit 0
    }
    $prevEnc2 = [Console]::OutputEncoding
    [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
    & powershell.exe -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'deploy_trae.ps1') 2>&1 | Out-File $log -Encoding utf8 -Append
    $traeCode = $LASTEXITCODE
    [Console]::OutputEncoding = $prevEnc2
    if ($traeCode -ne 0) {
        "Trae 站点未同步（exit=$traeCode）。GitHub Pages 已更新；可手动重跑 tools\deploy_trae.ps1 补部署。" | Out-File $log -Encoding utf8 -Append
    } else {
        if ($curVer) { (@{ deployedBuild = $curVer; deployedAt = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') } | ConvertTo-Json) | Out-File $stateFile -Encoding utf8 }
    }
    exit 0
}

# 失败 → retryHours 小时后重试（以此类推直到成功）
$next = (Get-Date).AddHours($rh)
$sd = $next.ToString('yyyy/MM/dd')
$st = $next.ToString('HH:mm')
$tr = "powershell.exe -ExecutionPolicy Bypass -File `"$PSScriptRoot\auto_sync_run.ps1`""
$out = & schtasks.exe /create /tn $taskRetry /tr $tr /sc once /sd $sd /st $st /f 2>&1
"失败(exit=$code)，安排 $sd $st 重试：$out" | Out-File $log -Encoding utf8 -Append
exit $code
