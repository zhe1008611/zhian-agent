# -*- coding: utf-8 -*-
"""启动知安（本地 DSL 模式，无需 Dify）。由 启动知安-本地DSL模式.bat 调用。"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def _find(child_hint):
    """按关键字匹配子目录，规避中文路径硬编码。"""
    for name in os.listdir(HERE):
        full = os.path.join(HERE, name)
        if os.path.isdir(full) and child_hint in name:
            return full
    raise SystemExit("找不到目录: " + child_hint)


def main():
    server_dir = _find("server-src")
    apps_dir = _find("dify-apps")
    front_dir = _find("zhian-login")
    app_py = os.path.join(server_dir, "app.py")
    if not os.path.isfile(app_py):
        raise SystemExit("缺少 app.py: " + app_py)

    env = os.environ.copy()
    env["ZA_LOCAL_DSL"] = "1"
    env["ZA_DSL_APPS_DIR"] = apps_dir
    env["ZA_FRONTEND_DIR"] = front_dir
    env["PYTHONIOENCODING"] = "utf-8"

    # 依赖自检
    try:
        import flask, bcrypt, requests, yaml  # noqa: F401
    except ImportError:
        print("安装依赖中...")
        subprocess.run([sys.executable, "-m", "pip", "install", "-r",
                        os.path.join(server_dir, "requirements.txt")], check=False)

    print("=" * 56)
    print("知安 - 本地 DSL 模式（不依赖 Dify）")
    print("启动后打开: http://127.0.0.1:8787")
    print("DSL 目录:", apps_dir)
    print("=" * 56)
    os.chdir(server_dir)
    # Windows 下 os.execve 会直接退出且无输出，用 subprocess 保持前台运行
    raise SystemExit(subprocess.run(
        [sys.executable, "app.py"], env=env, check=False).returncode)


if __name__ == "__main__":
    main()
