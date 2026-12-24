Unicode true
RequestExecutionLevel user
SetCompressor /FINAL zlib
Name "Mariana Desktop"
OutFile "${OUTPUT}"
Icon "assets\mariana.ico"
UninstallIcon "assets\mariana.ico"
InstallDir "$LOCALAPPDATA\Programs\Mariana Desktop"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Mariana Desktop"
VIAddVersionKey "FileDescription" "Mariana Desktop 安装与升级"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Mariana contributors"
!include "MUI2.nsh"
!include "WordFunc.nsh"
!include "LogicLib.nsh"
!include "${FILES}"
!define REG "Software\Microsoft\Windows\CurrentVersion\Uninstall\MarianaDesktop"
!define MUI_ICON "assets\mariana.ico"
!define MUI_UNICON "assets\mariana.ico"
!define MUI_WELCOMEPAGE_TEXT "安装或升级到 Mariana Desktop ${VERSION}（64 位）。$\r$\n$\r$\n请先从系统托盘退出 Mariana。现有会话和项目会保留在本机。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\app\Mariana.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro StopWith message code
    MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
    SetErrorLevel ${code}
    Quit
!macroend

!macro CheckClosed
    IfFileExists "$INSTDIR\app\Mariana.exe" 0 closed
    StrCpy $2 25
    retry:
    ClearErrors
    FileOpen $0 "$INSTDIR\app\Mariana.exe" a
    IfErrors 0 available
    IntOp $2 $2 - 1
    IntCmp $2 0 busy busy +1
    Sleep 200
    Goto retry
    busy:
    !insertmacro StopWith "请先在系统托盘中退出 Mariana Desktop，再重试。" 10
    available:
    FileClose $0
    closed:
!macroend

!macro ProbeFile relative
    IfFileExists "$R1\${relative}" 0 +5
    ClearErrors
    FileOpen $3 "$R1\${relative}" a
    IfErrors fileBusy
    FileClose $3
!macroend
!macro ProbeFolder relative
!macroend
!macro RemoveFile relative
    IfFileExists "$R1\${relative}" 0 +4
    Delete "$R1\${relative}"
    IfFileExists "$R1\${relative}" 0 +2
    StrCpy $R4 1
!macroend
!macro RemoveFolder relative
    ; A nonempty folder may contain user files.
    RMDir "$R1\${relative}"
!macroend

!macro Writable path
    IfFileExists "${path}" 0 +5
    ClearErrors
    FileOpen $3 "${path}" a
    IfErrors metadataError
    FileClose $3
!macroend

!macro Register version failure
    ClearErrors
    WriteRegStr HKCU "${REG}" "DisplayName" "Mariana Desktop"
    WriteRegStr HKCU "${REG}" "DisplayVersion" "${version}"
    WriteRegStr HKCU "${REG}" "DisplayIcon" "$INSTDIR\app\Mariana.exe"
    WriteRegStr HKCU "${REG}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${REG}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegDWORD HKCU "${REG}" "NoModify" 1
    WriteRegDWORD HKCU "${REG}" "NoRepair" 1
    IfErrors ${failure}
!macroend

!macro Restore source target
    IfFileExists "${source}" 0 +3
    Rename "${source}" "${target}"
    IfErrors recovery
!macroend

Section
    !insertmacro CheckClosed
    ReadINIStr $R2 "$INSTDIR\mariana-install.ini" "Mariana" "Version"
    StrCmp $R2 "" fresh
    ${VersionCompare} "$R2" "${VERSION}" $1
    StrCmp $1 1 0 stage
    !insertmacro StopWith "已安装更高版本，无法降级。" 11
    fresh:
    IfFileExists "$INSTDIR\app\*.*" occupied
    IfFileExists "$INSTDIR\Uninstall.exe" occupied
    IfFileExists "$INSTDIR\mariana-install.ini" 0 stage
    occupied:
    !insertmacro StopWith "目标目录中有未识别的程序，请检查安装目录。" 12
    stage:
    !insertmacro Writable "$INSTDIR\mariana-install.ini"
    !insertmacro Writable "$INSTDIR\Uninstall.exe"
    StrCpy $R1 "$INSTDIR\app"
    !insertmacro PreviousFiles Probe
    ClearErrors
    SetOutPath "$INSTDIR"
    GetTempFileName $R0 "$INSTDIR"
    IfErrors cannotStage
    StrCmp $R0 "" cannotStage
    Delete "$R0"
    IfErrors cannotStage
    SetOutPath "$R0\app"
    IfErrors cannotStage
    File /r "${SOURCE}\*.*"
    SetOutPath "$INSTDIR"
    IfErrors failed
    WriteINIStr "$R0\mariana-install.ini" "Mariana" "Version" "${VERSION}"
    WriteUninstaller "$R0\Uninstall.exe"
    IfErrors failed
    ReadINIStr $0 "$R0\mariana-install.ini" "Mariana" "Version"
    StrCmp $0 "${VERSION}" 0 failed
    IfFileExists "$R0\Uninstall.exe" 0 failed

    ; Keep the complete previous installation until the last shell write succeeds.
    IfFileExists "$INSTDIR\app\*.*" 0 +3
    Rename "$INSTDIR\app" "$R0\previous"
    IfErrors failed
    IfFileExists "$INSTDIR\mariana-install.ini" 0 +3
    Rename "$INSTDIR\mariana-install.ini" "$R0\old.ini"
    IfErrors restoreOld
    IfFileExists "$INSTDIR\Uninstall.exe" 0 +3
    Rename "$INSTDIR\Uninstall.exe" "$R0\old.exe"
    IfErrors restoreOld
    Rename "$R0\app" "$INSTDIR\app"
    IfErrors restoreOld
    Rename "$R0\mariana-install.ini" "$INSTDIR\mariana-install.ini"
    IfErrors undoApp
    Rename "$R0\Uninstall.exe" "$INSTDIR\Uninstall.exe"
    IfErrors undoMarker

    ; Custom /D installations have no shell integration.
    StrCmp $INSTDIR "$LOCALAPPDATA\Programs\Mariana Desktop" 0 committed
    IfFileExists "$SMPROGRAMS\Mariana Desktop.lnk" 0 +3
    Rename "$SMPROGRAMS\Mariana Desktop.lnk" "$R0\start.lnk"
    IfErrors undoUninstaller
    IfFileExists "$DESKTOP\Mariana Desktop.lnk" 0 +3
    Rename "$DESKTOP\Mariana Desktop.lnk" "$R0\desktop.lnk"
    IfErrors restoreLinks
    CreateShortCut "$SMPROGRAMS\Mariana Desktop.lnk" "$INSTDIR\app\Mariana.exe"
    CreateShortCut "$DESKTOP\Mariana Desktop.lnk" "$INSTDIR\app\Mariana.exe"
    IfErrors undoLinks
    !insertmacro Register "${VERSION}" undoRegistry
    committed:
    Delete "$R0\start.lnk"
    Delete "$R0\desktop.lnk"
    Delete "$R0\old.ini"
    Delete "$R0\old.exe"
    StrCpy $R1 "$R0\previous"
    StrCpy $R4 0
    !insertmacro PreviousFiles Remove
    RMDir "$R1"
    IfFileExists "$R1\*.*" 0 cleaned
    ; Never merge extra files into a new executable tree. Keep them in a
    ; visible, uniquely named directory next to it.
    StrCpy $5 0
    unique:
    IntOp $5 $5 + 1
    StrCpy $6 "$INSTDIR\升级保留文件-$5"
    IfFileExists "$6" unique
    ClearErrors
    Rename "$R1" "$6"
    IfErrors recovery
    MessageBox MB_OK "上版目录中的额外文件已保留在 $6。" /SD IDOK
    cleaned:
    RMDir "$R0"
    Goto done

    undoRegistry:
    StrCmp $R2 "" 0 previousRegistration
    DeleteRegKey HKCU "${REG}"
    Goto undoLinks
    previousRegistration:
    !insertmacro Register "$R2" undoLinks
    undoLinks:
    Delete "$SMPROGRAMS\Mariana Desktop.lnk"
    Delete "$DESKTOP\Mariana Desktop.lnk"
    restoreLinks:
    ClearErrors
    !insertmacro Restore "$R0\start.lnk" "$SMPROGRAMS\Mariana Desktop.lnk"
    !insertmacro Restore "$R0\desktop.lnk" "$DESKTOP\Mariana Desktop.lnk"
    undoUninstaller:
    ClearErrors
    Rename "$INSTDIR\Uninstall.exe" "$R0\Uninstall.exe"
    IfErrors recovery
    undoMarker:
    ClearErrors
    Rename "$INSTDIR\mariana-install.ini" "$R0\mariana-install.ini"
    IfErrors recovery
    undoApp:
    ClearErrors
    Rename "$INSTDIR\app" "$R0\app"
    IfErrors recovery
    restoreOld:
    ClearErrors
    !insertmacro Restore "$R0\old.exe" "$INSTDIR\Uninstall.exe"
    !insertmacro Restore "$R0\old.ini" "$INSTDIR\mariana-install.ini"
    IfFileExists "$R0\previous\*.*" 0 +3
    Rename "$R0\previous" "$INSTDIR\app"
    IfErrors recovery
    failed:
    Delete "$R0\mariana-install.ini"
    Delete "$R0\Uninstall.exe"
    StrCpy $R1 "$R0\app"
    !insertmacro CurrentFiles Remove
    RMDir "$R1"
    RMDir "$R0"
    cannotStage:
    !insertmacro StopWith "无法安装，请检查目录权限、剩余空间和正在运行的程序。" 13
    metadataError:
    !insertmacro StopWith "版本文件或卸载器不可写，未更改现有版本。请解除只读或占用后重试。" 14
    fileBusy:
    !insertmacro StopWith "程序文件正在使用或不可写，请解除占用后重试升级。" 17
    recovery:
    !insertmacro StopWith "恢复原版本时目录被占用，已保留备份。请检查 $R0。" 16
    done:
SectionEnd

Section "Uninstall"
    !insertmacro CheckClosed
    ReadINIStr $0 "$INSTDIR\mariana-install.ini" "Mariana" "Version"
    StrCmp $0 "${VERSION}" verified
    !insertmacro StopWith "安装位置或版本不匹配，请使用当前版本的卸载程序。" 15
    verified:
    !insertmacro Writable "$INSTDIR\mariana-install.ini"
    !insertmacro Writable "$INSTDIR\Uninstall.exe"
    StrCpy $R1 "$INSTDIR\app"
    !insertmacro CurrentFiles Probe
    StrCpy $R4 0
    !insertmacro CurrentFiles Remove
    StrCmp $R4 0 0 fileBusy
    RMDir "$R1"
    StrCmp $INSTDIR "$LOCALAPPDATA\Programs\Mariana Desktop" 0 metadata
    ClearErrors
    IfFileExists "$SMPROGRAMS\Mariana Desktop.lnk" 0 +2
    Delete "$SMPROGRAMS\Mariana Desktop.lnk"
    IfFileExists "$DESKTOP\Mariana Desktop.lnk" 0 +2
    Delete "$DESKTOP\Mariana Desktop.lnk"
    IfErrors fileBusy
    ReadRegStr $0 HKCU "${REG}" "InstallLocation"
    StrCmp $0 "$INSTDIR" 0 metadata
    DeleteRegKey HKCU "${REG}"
    IfErrors fileBusy
    metadata:
    ClearErrors
    Delete "$INSTDIR\mariana-install.ini"
    IfErrors fileBusy
    Delete "$INSTDIR\Uninstall.exe"
    IfErrors restoreMarker
    RMDir "$INSTDIR"
    Goto done
    restoreMarker:
    WriteINIStr "$INSTDIR\mariana-install.ini" "Mariana" "Version" "${VERSION}"
    metadataError:
    fileBusy:
    !insertmacro StopWith "卸载未完成，文件正在使用或不可写。请解除占用后再次运行卸载程序。" 17
    done:
SectionEnd
