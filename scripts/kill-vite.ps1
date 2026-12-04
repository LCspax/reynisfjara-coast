Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'vite' } |
  ForEach-Object {
    try {
      Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop
      Write-Output ("killed " + $_.ProcessId)
    } catch {
      Write-Output ("failed " + $_.ProcessId)
    }
  }
