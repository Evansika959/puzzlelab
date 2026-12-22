@echo off
cd /d "%~dp0"
where python >nul 2>nul || (echo Python 3.10+ not found. Get it from https://www.python.org/downloads/ & pause & exit /b 1)
python -c "import tornado" 2>nul || python -m pip install -r requirements.txt || (pause & exit /b 1)
python server.py --open %*
pause
