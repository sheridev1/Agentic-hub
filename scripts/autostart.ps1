# Runs scripts/on-open.ps1 whenever you open the laptop: at sign-in, when you unlock it, and when it wakes
# from sleep. That script starts Agent Hub and cswap auto if they aren't running and tells the Brain you're here.
#   npm run autostart       install the "Agent Hub" scheduled task
#   npm run autostart:off   remove it
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$name = 'Agent Hub'
$startup = [Environment]::GetFolderPath('Startup')
# Earlier versions used Startup-folder shortcuts; the scheduled task replaces them.
foreach ($old in 'Agent Hub server', 'Claude account switcher') {
  $lnk = Join-Path $startup "$old.lnk"
  if (Test-Path $lnk) { Remove-Item $lnk; "Removed old shortcut $lnk" }
}
if ($Remove) {
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $name -Confirm:$false; "Removed the '$name' scheduled task" }
  return
}

$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$script = Join-Path $PSScriptRoot 'on-open.ps1'
$esc = { param($s) [Security.SecurityElement]::Escape($s) }
$wake = "<QueryList><Query Id=`"0`" Path=`"System`"><Select Path=`"System`">*[System[Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1]]</Select></Query></QueryList>"
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Agent Hub: start the server and cswap auto, and start your day, whenever you open the laptop.</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>$(& $esc $user)</UserId></LogonTrigger>
    <SessionStateChangeTrigger><Enabled>true</Enabled><StateChange>SessionUnlock</StateChange><UserId>$(& $esc $user)</UserId></SessionStateChangeTrigger>
    <EventTrigger><Enabled>true</Enabled><Subscription>$(& $esc $wake)</Subscription></EventTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>$(& $esc $user)</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT10M</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>powershell.exe</Command>
      <Arguments>-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "$(& $esc $script)"</Arguments>
      <WorkingDirectory>$(& $esc (Split-Path -Parent $PSScriptRoot))</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
Register-ScheduledTask -TaskName $name -Xml $xml -Force | Out-Null
"Installed the '$name' scheduled task: it runs at sign-in, unlock and wake."
