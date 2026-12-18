# 知安课程智能体

本仓库用于课程团队开发。Flask 提供业务接口和前端页面，SQLite 存储本地数据。默认启动方式在本地解析 Dify 工作流，无需导入离线镜像。模型生成仍需另行配置服务。

## Windows 快速启动

在仓库根目录使用 PowerShell 和 Python 3.13。首次安装依赖需要联网。

```powershell
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r server-src/requirements.txt
.\.venv\Scripts\python.exe start_local.py
```

打开 http://127.0.0.1:8787/ ，用新账号注册。首次启动在 server-src 创建空数据库和随机会话密钥。仓库没有预置账号、管理员、题库和课件。没有课程资料时检索为空，缺少资产的提示属预期。教师审核与管理员初始化需由部署方单独安排。仅在本机开发使用，不要直接暴露到公网。

## 模型与课程数据

默认使用智谱配置模板，密钥留空。需要生成能力时，将 server-src/config.example.json 复制为同目录的 config.local.json，填写个人 llm_key 并重启。也可通过服务端环境变量 ZA_LOCAL_LLM_KEY 提供凭据。不要把密钥写入前端、工作流或提交记录。

- server-src/app.py 管理账号、课程、作业和对话接口。
- server-src/dify_local_adapter.py 与 dify_local_engine.py 负责本地工作流执行。仅加载经团队审核的工作流，其中可包含可执行代码。
- server-src/skills 包含教、学、问、练、测、操、评七项技能说明。
- dify-apps 包含课程总管、七个专题工作流及三个候选版本。候选版本需单独验证。
- zhian-login 包含网页和静态资源。
- 课程资料放在 server-src/assets-lib，索引逻辑见 server-src/build_index.py。实际资料及生成的数据库留在本地。

## 测试与协作

```powershell
.\.venv\Scripts\python.exe -m pip install pytest
Push-Location server-src
..\.venv\Scripts\python.exe -m pytest -q
Pop-Location
```

建议使用私有仓库，在独立分支提交变更。提交前查看 git diff --cached 和 git status，检查敏感配置、课程内容授权及第三方资源许可。打包程序、离线镜像、数据库、本机配置和备份均不随源码分发。
