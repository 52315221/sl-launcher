@echo off
chcp 65001 >nul
title 오라 RNG 서버
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js 가 설치되어 있지 않아요.
  echo  지금 열리는 웹사이트에서 LTS 버전을 설치한 뒤 이 파일을 다시 실행해 주세요.
  echo.
  start https://nodejs.org
  pause
  exit /b
)
echo.
echo  오라 RNG 서버를 시작합니다.
echo  이 창을 닫으면 서버가 꺼지고 게임도 멈춰요. 게임하는 동안 열어 두세요.
echo.
start "" /min cmd /c "ping 127.0.0.1 -n 3 >nul & start http://localhost:3000"
node server.js
echo.
echo  서버가 종료되었어요. 이미 다른 창에서 켜져 있다면 그 창을 쓰면 됩니다.
pause
