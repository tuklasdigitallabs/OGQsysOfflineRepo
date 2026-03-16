!macro customInstall
  ; Add an inbound firewall rule scoped to the installed QSys executable.
  ; This allows LAN devices to reach the local HTTP server hosted by QSys.
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="QSys Local Inbound" dir=in action=allow program="$INSTDIR\QSys Local.exe" enable=yes profile=private'

  ; If adding by program fails (often due to non-elevated install), surface guidance.
  Pop $0
  StrCmp $0 "0" done
  MessageBox MB_ICONEXCLAMATION|MB_OK "QSys could not create a Windows Firewall rule automatically. To allow other devices on your network to access this PC, run installer as Administrator or add firewall rule manually for $INSTDIR\QSys Local.exe."
done:
!macroend

!macro customUnInstall
  ; Remove the rule on uninstall (best-effort).
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="QSys Local Inbound" program="$INSTDIR\QSys Local.exe"'
!macroend
