@echo off
title YHagent local server (close this window to stop)
cd /d d:\code\YHagent\server
echo starting YHagent server...
yhagent-server-local.exe
echo.
echo server exited. press any key to close...
pause >nul
