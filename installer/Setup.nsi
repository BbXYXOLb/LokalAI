Unicode true
!include "x64.nsh"
Name "LokalAI Setup"
OutFile "${OUTPUT}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SilentInstall silent

Section
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\payload"
  File /r "${PAYLOAD}/*"
  StrCpy $1 "$SYSDIR\cmd.exe"
  ${If} ${RunningX64}
    StrCpy $1 "$WINDIR\Sysnative\cmd.exe"
  ${EndIf}
  ExecWait '"$1" /D /C ""$PLUGINSDIR\payload\installer\Setup.cmd""' $0
  SetErrorLevel $0
SectionEnd
