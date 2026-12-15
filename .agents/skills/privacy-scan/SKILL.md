---
name: privacy-scan
description: 改动文档、测试夹具、录制样本或准备公开导出时，用 scripts/privacy-scan.mjs 守住公开面 0 命中，用 export-fixture 从 evidence 导出脱敏夹具。
---

# 公开面隐私扫描

## 何时用

- 提交前：新增或修改 docs、test 夹具、录制帧、注释里的示例路径或模型 ID。
- 测试需要真实进程录制的数据时：不要直接读 `evidence/`，先导出脱敏夹具。
- 准备公开导出前：复核 tip 树与报告。

## 命令

```sh
node scripts/privacy-scan.mjs --all                 # 公开面（evidence/ 只计数），期望 hits: 0
node scripts/privacy-scan.mjs --all --no-denylist   # 只跑入库形状规则（CI 等价口径）
node scripts/privacy-scan.mjs path/a.md path/b.mjs   # 只扫这些文件
git show HEAD:docs/x.md | node scripts/privacy-scan.mjs --stdin --name docs/x.md
node scripts/export-fixture.mjs evidence/<src> test/fixtures/recorded/<dst>
node scripts/export-public-tree.mjs <仓库外空目录>          # 从 HEAD 导出公开树 + PUBLIC-TREE-MANIFEST.json
bash scripts/verify-public-tree.sh --logs <仓库外目录>      # 临时单基线仓里按 CI 顺序全量验，做完自删
```

## 公开导出树

- 排除规则写在 `scripts/export-public-tree.mjs` 的 `EXCLUDE_RULES`，导出只读提交里的 blob，不读工作树。新增内部盘点件时把路径加进 `internal-audit`，不要靠 `--exclude` 临时传。
- 导出树里指向排除路径的 Markdown 链接会降成纯文本，README 文档索引里整行指向排除件的会删行，清单记录在 manifest 的 `transforms`。
- `filesSha256` 只对导出文件取指纹：只改了排除路径的两个提交指纹相同，可用来证明归档的验证日志对应当前公开树。
- `.gitleaks.toml` 的白名单必须同时写 `targetRules`、`condition = "AND"`、精确文件和取值形状。gitleaks 8.30 在不写 `targetRules` 的全局白名单里把 `paths` 当整文件跳过。`verify-public-tree.sh` 的金丝雀一步会往每个白名单文件埋一枚假密钥，要求全部被报出。

## 规则要点

- 真实值（姓名、私有网关别名、私有主机名、内部项目名）只写本地 `.privacy-denylist`（已 gitignore）或 `~/.infinite-code/privacy-denylist`。入库规则只写形状，用片段拼接构造，脚本自扫必须为 0。
- 合成值要选扫描器放行的形状：家目录用 `/Users/alice` 或 `/Users/example`，内网地址第三段写 0（`192.168.0.9`、`100.64.0.7`），provider 用 `custom:example` / `demo-gw` / `acme`，实体 ID 用 `proj-00000000`，假密钥用无数字的低熵串。
- 不为过扫描加豁免或缩小范围。命中了就改写内容；守卫词表也用拼接写法。
- 测试读录制数据只读 `test/fixtures/recorded/**`。产出型截图经 `test/helpers/evidence-out.mjs`，没有 `evidence/` 时落临时目录。
- 硬判据：`mv evidence <scratch> && npm test` 必须 fail=0；跑完把目录移回。

## 坑

- export-fixture 写出前会复扫，残留命中或疑似密钥就拒写。遇到拒写，补替换规则或本地 denylist，不要手改产物。
- 文档里用来示例的路径和别名本身也会被扫，示例要写成占位形式，如 `/Users/<name>`、`example-1`。
- `audit-i18n-shared-keys --verify` 在 main 上就不一致（既有问题），不要当成迁移回归。
