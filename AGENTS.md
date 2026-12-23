# 圈问：给 AI 的说明

圈问是读 PDF 的本地小工具：读者在书页上圈一处、问一句，由本机的 Claude Code 回答。你可以用命令行 `qw.mjs` 打开书、翻到某页、读读者的问答和标注、替自己加一条回答或标注。不需要看源码，也不需要知道端口和钥匙。

## 三条规矩

1. **只用 `node qw.mjs …` 读写，不要直接改“数据”目录里的文件。** 窗口开着时命令会自动交给窗口写，页面一秒内就地更新；窗口没开时命令自己写文件。你不用管是哪种。
2. **只加自己的，不动读者的。** 你加的内容会标上“AI 加的”，读者能一键撤销；`rm` 也只能撤掉 AI 加的。
3. **别在读者看书时随便翻页、换书。** `open` 和 `goto` 会动读者眼前的窗口，读者要你翻你才翻。加标注、加回答不需要先翻到那一页。

## 命令

在仓库目录里运行（在别处运行就写 `qw.mjs` 的完整路径）。每个命令都能加 `--json`，要解析结果时一律加上。

```sh
node qw.mjs status                       # 窗口开没开，现在是哪本书、第几页、是不是正在回答
node qw.mjs books                        # 所有的书和编号

node qw.mjs open "D:/书/数学分析.pdf" --page 3   # 打开这本并跳到第 3 页；窗口没开会先开。返回时窗口已经停在那一页
node qw.mjs open --book 数学分析 --page 3        # 打开过的书可以用标题的一部分或编号
node qw.mjs goto 12                      # 现在这本跳到第 12 页

node qw.mjs show last                    # 读者最新一条问答的全文（不算 AI 加的）；有圈图时给出图片文件的完整路径，直接读那个文件就能看
node qw.mjs show 3f2a9c1e                # 某一条；编号写前 6 位以上就行
node qw.mjs list                         # 全部问答和标注，从旧到新
node qw.mjs list --type qa --last 5      # 最近 5 条问答
node qw.mjs list --page 3                # 第 3 页上的
node qw.mjs list --by reader             # 只看读者自己的；--by ai 只看 AI 加的
node qw.mjs list --since 2h --json       # 最近两小时的

node qw.mjs answer --to last --text "补充一点：……"                      # 接着读者最新那条问答再答一条，页码和问题照它的
node qw.mjs answer --page 3 --question "这页在讲什么" --file 回答.md      # 新加一条，长内容从文件读；--file - 从标准输入读

node qw.mjs mark --page 3 --quote "极限存在的充要条件" --note "后面第 5 节要用"   # 标出一句原文，首选
node qw.mjs mark --page 3 --box 0.1,0.2,0.5,0.08 --note "这个图"          # 框：左上角 x,y、宽,高
node qw.mjs mark --page 3 --point 0.5,0.4 --note "这一点"                 # 点：x,y

node qw.mjs rm 3f2a9c1e-8d4b-4c57-9f0e-1a2b3c4d5e6f     # 撤掉自己加的，要写完整编号
```

- **页码**是 PDF 的第几页，从 1 开始，不是书上印的页码。
- **`--quote`** 要和书上的字一样，大小写算数，空格和换行不计较，挑一小段就够，不要跨页。窗口正开着这本书时会当场核对，那一页没有这句就报错、什么也不加；加上了就是找到了，结果里 `found` 是 `true`。窗口没开时没法核对，`found` 是 `null`。同一页有几处一样的，标第一处，要标后面的就多引几个字。扫描的书没有字可引，用 `--box` 或 `--point`。
- **坐标**是占页面宽、高的比例，0 到 1，左上角是 `0,0`。
- **回答**用 Markdown，公式写 `$…$` 或 `$$…$$`，不要在回答里重复问题。**有公式或分段就不要写在 `--text "…"` 里**：shell 会把 `$` 当变量，公式悄悄就错了。从标准输入送，结束标记加引号（Windows 上写进一个 UTF-8 文件再 `--file`）：

  ```sh
  node qw.mjs answer --to last --file - --json <<'EOF'
  第一段。

  第二段，$\int_a^b f \le M(b-a)$。
  EOF
  ```
- **哪本书**：不写 `--book` 就是窗口里开着的那本；窗口没开就是上次看的那本。结果里总会写明是哪本。
- **只拿新的**：`--since` 可以写 `30m`、`2h`、`1d`、`2026-12-23`（本地零点）或完整的 ISO 时间。`list --json` 的结果里有 `now`，下次 `list --since <那个 now>` 就只给那一刻之后新加的，读者的和 AI 的都算；只关心读者的加 `--by reader`，或者自己写完以后再取一次 `now`。重新答过的问答时间会更新，也会算新的。早先画的标注没有记时间，只在不带 `--since` 时出现。

## 结果和出错

- 成功：退出码 0。`--json` 时是一个对象，`"ok": true`。`show` 的内容在 `entry` 里，`list` 的在 `entries` 里，`answer`、`mark` 新加的那条在 `entry` 里（`entry.id` 就是编号）。
- 退出码 0 就是已经写进去了；`shown` 是 `true` 表示窗口开着、已经推到页面上，`false` 表示读者下次打开这本书时看到；想再看一眼用 `show <编号>`。
- 失败：退出码不为 0（2 是命令写错了，1 是没做成），并说明原因和下一步；`--json` 时是 `{"ok": false, "error": "原因", "next": "下一步"}`。照 `next` 做就行。失败时什么都不会写进去。

`list` 和 `show` 给的每一条：

| 字段 | 意思 |
| --- | --- |
| `type` | `qa` 问答，`mark` 标注 |
| `id` `page` `at` | 编号、第几页、时间（ISO 格式的 UTC；`null` 是早先没记） |
| `by` | `reader` 读者的，`ai` 命令行加的 |
| `q` `a` `quote` `partial` `replyTo` `crop` | 问答：问题、回答、选中的原文、是不是没答完、接着哪一条、圈图的文件路径 |
| `kind` `quote` `note` `box` | 标注：`stroke` 手画、`region` 框、`point` 点、`quote` 原文；原文；说明；位置 `[x, y, 宽, 高]`，引原文的没有位置，是 `null` |

读者手画的标注只有位置，没有文字；想知道画在什么内容上，去看 PDF 的那一页。

## “数据”目录

在仓库下的 `数据/`，或环境变量 `QW_DATA` 指的地方。可以看，**全都不要直接改**：

| 文件 | 内容 |
| --- | --- |
| `书名-<10 位>/记录.jsonl` | 问答，一行一条 JSON：`id` `page` `anchor` `q` `a` `at`，可能有 `partial` `by` `replyTo` `model` |
| `书名-<10 位>/标注.json` | `{ "marks": [{ "id", "page", "inner" 或 "quote", 可能有 "at" "by" "note" }], "off": [擦掉了圈的问答编号] }` |
| `书名-<10 位>/<编号>.webp` | 那条问答的圈图 |
| `书名-<10 位>/问答.md` | 由记录生成，改了也会被重新生成盖掉 |
| `书名-<10 位>/*-损坏备份-*` | 文件坏过时留的原样备份，不要删 |
| `书名-<10 位>/书.json` `看到哪.json`、`上次.json` `设置.json` | 书的位置、读到哪、设置 |
| `连接.json` | 正开着的窗口的端口和**钥匙**。命令行自己会用；不要读它、不要把内容写到别处 |

## 改这个仓库的代码

- `npm ci`，`npm run build`（改了 `src/` 必须重新构建），`npm run types`，`npm test`。
- 测试只用 `QW_MOCK_CLAUDE=1` 的假回答和 `test/pdf.mjs` 现做的 PDF，`QW_DATA` 指到临时目录。不要拿 `数据/` 里真实的书和笔记试。
- `server.mjs` 本地服务，`store.mjs` 读写“数据”目录（所有写入都走它），`link.mjs` 找到开着的窗口，`qw.mjs` 命令行，`src/page.ts` 页面，`src/pdf-tool.ts` PDF 那一栏，`src/stream.ts` 边出边画的回答。
- 动了页面的滚动、画线或回答显示，跑一次 `node test/perf.mjs`（500 页加 300 条问答），这三样不该有超过 50 毫秒的长任务。
- “数据”里只加可选字段，旧数据要能直接打开。服务只听 127.0.0.1，网页安全策略不放宽，不加运行时依赖。
