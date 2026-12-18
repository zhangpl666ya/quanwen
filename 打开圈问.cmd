@echo off
cd /d "%~dp0"
start "quanwen" /min node server.mjs %*
