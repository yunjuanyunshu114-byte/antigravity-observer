@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 将一并卸载主窗口挂件、观察窗、Sidecar、Skill，并删除本插件专属缓存。
echo 自定义图片和 HUD 设置若存在会另行备份。不删除会话、其他插件或客户端公共缓存。
echo 将关闭目标 Antigravity 并重新启动，请先保存工作。
pause
node "%~dp0setup.cjs" --uninstall --kill --relaunch %*
if errorlevel 1 (
  echo [!] 插件卸载未完成，请查看上方报错和文件路径。
  pause
  exit /b 1
)
echo [OK] 已确认观察窗、插件安装目录和专属数据目录均已移除。
timeout /t 3 >nul
exit /b 0
