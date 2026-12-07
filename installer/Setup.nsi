Unicode true
!include "x64.nsh"
!include "Sections.nsh"
!include "FileFunc.nsh"
Name "LokalAI Setup"
OutFile "${OUTPUT}"
!ifdef APP_VERSION
VIProductVersion "${FILE_VERSION}"
VIAddVersionKey "ProductName" "LokalAI"
VIAddVersionKey "FileDescription" "LokalAI Setup"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
!endif
RequestExecutionLevel user
SetCompressor /SOLID lzma

Function .onInit
  System::Call 'shell32::IsUserAnAdmin() i .r0'
  ${If} $0 != 0
    IfSilent elevated_exit
    MessageBox MB_OK|MB_ICONINFORMATION "Установщик LokalAI запущен от имени администратора.$\r$\n$\r$\nЗакройте это окно и откройте установщик двойным щелчком в Проводнике. Не выбирайте «Запуск от имени администратора». Если вы вошли под другой учётной записью, вернитесь в свою обычную.$\r$\n$\r$\nWindows сама запросит разрешение, если оно понадобится для системного компонента."
    elevated_exit:
    SetErrorLevel 5
    Abort
  ${EndIf}
FunctionEnd

Page components
Page instfiles

Section "LokalAI (required)" Core
  SectionIn RO
SectionEnd
Section "Docker Desktop и Ollama (локальный движок)" DockerEngine
SectionEnd
Section /o "LibreOffice (Office documents)" Office
SectionEnd
Section /o "Tesseract (OCR)" Ocr
SectionEnd
Section /o "Python + PyMuPDF (PDF)" Pdf
SectionEnd

Section
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\payload"
  File /r "${PAYLOAD_GLOB}"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/LOKALAIMIGRATION" $R1
  IfErrors normal_setup
  StrCpy $2 " -MigrationPrepare"
  Goto exec_setup
  normal_setup:
  StrCpy $2 ""
  ${If} ${SectionIsSelected} ${DockerEngine}
    StrCpy $2 "$2 -WithDocker"
  ${Else}
    StrCpy $2 "$2 -SkipDocker"
  ${EndIf}
  ${If} ${SectionIsSelected} ${Office}
    StrCpy $2 "$2 -LibreOffice"
  ${EndIf}
  ${If} ${SectionIsSelected} ${Ocr}
    StrCpy $2 "$2 -Tesseract"
  ${EndIf}
  ${If} ${SectionIsSelected} ${Pdf}
    StrCpy $2 "$2 -PythonPdf"
  ${EndIf}
  exec_setup:
  StrCpy $1 "$SYSDIR\cmd.exe"
  ${If} ${RunningX64}
    StrCpy $1 "$WINDIR\Sysnative\cmd.exe"
  ${EndIf}
  ExecWait '"$1" /D /C ""$PLUGINSDIR\payload\installer\Setup.cmd"$2"' $0
  SetErrorLevel $0
  ${If} $0 == 20
    Quit
  ${EndIf}
SectionEnd
