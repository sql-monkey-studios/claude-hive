@echo off
rem Windows: runs every bench mode (about 5 minutes) and leaves results.txt and the videos in this folder.
rem Double-click it and leave the window in front.
cd /d "%~dp0"
del /q results.txt 2>nul
echo Measuring. A window opens; leave it in front for about 5 minutes.
start "" /wait "%~dp0call-recorder-bench.exe" --log-file "%~dp0bench.log" -- %*
set RC=%ERRORLEVEL%
if exist results.txt (type results.txt) else (echo No results.txt was written. Send bench.log instead.)
echo.
echo Done. Send results.txt from this folder.
timeout /t 60 2>nul
exit /b %RC%
