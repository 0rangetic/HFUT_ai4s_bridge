$ErrorActionPreference = 'Stop'

$TaskName = 'HFUT-AI4S-Bridge'
$WorkDir = Split-Path -Parent $PSScriptRoot
$NodeExe = (Get-Command node -ErrorAction Stop).Source
$BridgeScript = Join-Path $WorkDir 'bridge.mjs'

$Action = New-ScheduledTaskAction -Execute $NodeExe -Argument "`"$BridgeScript`"" -WorkingDirectory $WorkDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Description 'HFUT AI4S API Bridge & Local Console' -Force | Out-Null

Write-Output "已注册开机自启计划任务: $TaskName"
Write-Output "下次登录自动后台运行；如需立即启动可执行: Start-ScheduledTask -TaskName '$TaskName'"
