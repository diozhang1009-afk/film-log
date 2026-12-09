# 安装/更新 film-log 每日自动同步计划任务（每天 22:00）
# 用法: powershell -ExecutionPolicy Bypass -File tools\install_schedule.ps1
# 说明: 任务指向本仓库当前路径；仓库移动后需重新运行本脚本。
#       设置：允许电池供电时启动、错过后尽快补跑、单次最多 2 小时。
$repo = Split-Path -Parent $PSScriptRoot
$name = 'FilmLogAutoSync'
$script = Join-Path $PSScriptRoot 'auto_sync_run.ps1'

# 清理旧版每月任务（15 日 / 30 日）与遗留重试任务
foreach ($old in @('FilmLogAutoSync_15', 'FilmLogAutoSync_30', 'FilmLogAutoSyncRetry')) {
    $null = & schtasks.exe /delete /tn $old /f 2>&1
}

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script + '"')
$trigger = New-ScheduledTaskTrigger -Daily -At '22:00'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

$info = Get-ScheduledTask -TaskName $name
$next = (Get-ScheduledTaskInfo -TaskName $name).NextRunTime
Write-Output ('已安装: 每天 22:00 运行 auto_sync_run.ps1（状态 ' + $info.State + '，下次 ' + $next + '）')
Write-Output '同步并 push 成功后会调用 deploy_trae.ps1 重新部署 Trae「我的站点」（失败仅记日志，不影响 GitHub Pages）。'
Write-Output "仓库路径: $repo（如移动仓库，请重跑本脚本）"
Write-Output '卸载: schtasks /delete /tn FilmLogAutoSync /f'
Write-Output '立即测试: powershell -ExecutionPolicy Bypass -File tools\auto_sync_run.ps1'
