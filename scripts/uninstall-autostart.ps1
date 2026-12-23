$ErrorActionPreference = 'Stop'

$TaskName = 'HFUT-AI4S-Bridge'
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Output "已移除开机自启计划任务: $TaskName"
} else {
  Write-Output "未找到计划任务: $TaskName"
}
