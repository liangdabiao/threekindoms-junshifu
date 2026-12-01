@echo off
rem 军师府服务端（DeepSeek 决策）——崩溃/断电后 3 秒自动重启，挂机常驻用。
rem 用法：双击本文件，窗口保持最小化即可；彻底停止 = 关闭本窗口。
rem 运行日志同时写在本目录 server-run.log。
title 军师府服务端 (agent-server :8765)
cd /d "%~dp0"
:loop
echo [%date% %time%] 启动 agent-server ...
node server.mjs >> server-run.log 2>&1
echo [%date% %time%] 服务端退出，3 秒后自动重启（要彻底停止请直接关闭本窗口）>> server-run.log
timeout /t 3 /nobreak >nul
goto loop
