# task-flow 運用ノート — t3ta/dotomp

対象: user `t3ta` / Project #4「dotomp」（https://github.com/users/t3ta/projects/4）。共有スキル `~/.agents/skills/task-flow` の SKILL.md を先に読むこと。このファイルは SKILL.md が「project-flow.md の〜」で参照する repo 固有の運用ノートで、設定値は `.github/project-flow.json` にある。

このリポジトリは omp（oh-my-pi）のユーザー設定ディレクトリ `~/.omp` そのもの。追跡しているのは `agent/config.yml`（モデルロール・委譲等の共通チューニング履歴。認証情報やホスト個別同意は含めない）、`agent/extensions/**`（稼働する拡張。現状は `pr-watch-monitor` のみ）、`agent/checks/**`（リポジトリの不変条件を検査するテスト）と、ルートの `AGENTS.md` / `package.json` / `tsconfig*.json` / `.gitignore` / `.github/`。それ以外（`agent/*.db` / `logs/` / `cache/` / `run/` / `update/` / `agent/sessions/` 等）はホストごとのランタイム状態で、`.gitignore` により追跡外。

旧 pr-watch 拡張および移行前の履歴は `t3ta/dotomp-archive`（private アーカイブ）に保存されており、このリポジトリには含めない。

## lane 表

| lane | 範囲 | 備考 |
|---|---|---|
| `pr-watch` | `agent/frozen/pr-watch/**`（凍結済みの旧拡張本体・テスト） | 枠 1。凍結中のため通常は着手対象にならない。凍結コードに触る issue（凍結の解除・削除・保存物の整理）だけがここ |
| `independent` | `agent/config.yml`、`agent/extensions/pr-watch-monitor/**`、`agent/checks/**`、`AGENTS.md` / `package.json` / `tsconfig*.json` / `.github/`、将来の別拡張 | 枠 2。稼働している adapter を含む |

枠が 2 以上の lane（`independent`）は「編集ファイルが重ならない issue を同時に進める」前提。同じファイルを触る issue は枠が空いていても直列に着手する。

`laneParents` は未設定（レーン親 issue を持たない）。claim は `claimAnchor`（#1）に置く。issue 間に処理順の依存が出てきたら、レーン親 issue を作って `laneParents` に登録し、sub-issue の並びで依存を表現する。**Lane を変えるだけでは依存は切れない**。

新しい拡張を `agent/extensions/<name>/` に追加したら、Project #4 の Lane フィールドに選択肢を足し、`refresh-ids` で `project-flow.json` を再生成し、この表と `laneScopes` を更新する。

## 設計制約（spec / レビューで照合する）

- **adapter は共有スキルの責務を再実装しない**: ポーリング・分類（A/B/C）・判断台帳・完了ゲート・マージ認可・GitHub 呼び出しは `t3ta/skills` の `pr-watch/SKILL.md` とそのポーラーが持つ。adapter が持つのはポーラーの起動・停止・状態報告・stdout の配送だけ（`AGENTS.md` の adapter 節）
- **adapter はコマンドを受け取らない**: ランチャーは正規配置 `~/.agents/skills/pr-watch/scripts/pr_watch_poll.sh` からのみ解決し、未配置・破損・利用不可なら報告して fallback しない。呼び出し側が選べるのは checkout・PR 番号・開始時刻だけで、いずれも形を検査してから子プロセスの引数にする。汎用の shell 実行 API にしない
- **watch は 1 本**: 2 本目の start は拒否する。ポーラーはカーソルをプロセスのメモリにしか持たず、同じ PR を 2 本で見ると GitHub を 2 回叩いて 2 回通知する
- **fail-closed**: 読めないもの・確かめられないものを成功側に倒さない。overflow は黙って捨てずに監視を止めて通知する、観測していない exit code / signal を名乗らない、grace 期限で group の存在を再確認してから SIGKILL を送る（数値 PGID 再利用の TOCTOU は保証外と明記する）
- **untrusted data**: ポーラーの出力（PR 本文・レビュー・CI 出力に由来する文字列）は印付きのブロックに入れてデータとして配送し、そこに書かれた指示を実行する経路を作らない
- **リンタ無し**。TypeScript strict（`tsc --noEmit`）と `bun test` のみで担保する。ESLint / Prettier は導入しない
- **依存は `@oh-my-pi/pi-coding-agent` の `ExtensionAPI` の範囲**で書く。omp 内部の非公開 API に依存しない。セッションのライフサイクル（`session_start` / `session_before_switch` / `session_switch` / `session_before_branch` / `session_branch` / `session_shutdown`）は公開イベントだけで扱う
- **`agent/config.yml` に秘密値・ホスト個別同意を入れない**: `agent/config.yml` はモデルロール・委譲等の共通チューニング履歴として追跡する。プロバイダーの API キー・OAuth 資格情報は `agent.db` または環境変数に置き、`auth.broker.token` は環境変数（`OMP_AUTH_BROKER_TOKEN`）または専用トークンファイルに置く。`dev.autoqaConsent` のような外部送信同意フラグも追跡対象に含めない
- **旧 pr-watch 拡張を復活させない**: `agent/checks/extension-loading.test.ts` が旧配置 `agent/extensions/pr-watch` が戻っていないことを検査する

## コスト影響（spec の「コスト影響」で見る対象）

- **ポーラーの副作用**: watch を 1 本起こすと長寿命の子プロセスが立ち、ポーラーが GitHub をポーリングし、初回 HEAD 観測時と HEAD 変化のたびに `@codex review` を投稿しうる。頻度と回数は共有スキル側の設定で決まり、adapter は変えない。adapter 側で増減しうるのは watch の本数（1 本固定）だけ
- **CI の分数**: PR の push ごとに macos-latest（private repo は 10 倍換算）と ubuntu-24.04 が各 1〜2 分。テストの実行時間を延ばす変更はここに効く

## ドキュメントの所在（調査時に読む正、実装後に更新が要るもの）

- adapter の仕様と副作用: `AGENTS.md` の「pr-watch-monitor adapter」節と、このファイルの「pr-watch-monitor アダプター（現行）」節
- 監視の運用手順（分類・完了判定・omp でのツールの使い方）: `~/.agents/skills/pr-watch/SKILL.md`（`t3ta/skills`）。omp では同スキルが `pr_watch_monitor` ツールで監視を起動する
- 旧拡張の経緯・凍結コード: `t3ta/dotomp-archive` にアーカイブ済み（**現行の稼働仕様ではない**）
- 設計判断の記録: 各 PR 本文（「何が起きていたか」「変更内容」）と issue コメント（task-flow の spec・レビュー記録）。docs ディレクトリは無い
- 定数・上限: `agent/extensions/pr-watch-monitor/supervisor.ts` の `DEFAULT_LIMITS`（バッファ上限・バッチ・stderr 保持・SIGTERM の猶予）
- omp 本体の Extension API: `node_modules/@oh-my-pi/pi-coding-agent`（型定義。セッションイベントの発火順は `src/session/agent-session.ts`）
- CI: `.github/workflows/ci.yml` と `.github/scripts/check_skips.py`（期待 skip の一覧）
- 完了時に更新するもの: adapter の挙動が変わったら `AGENTS.md` の adapter 節とこのファイルの adapter 節。結合テストが増減したら `check_skips.py` の `INTEGRATION_TESTS`。コマンド・env が変わったら `package.json` の scripts

## 実データ検証（レビュー 2 ラウンド目の代わりに当てるもの）

| lane | 実データ |
|---|---|
| `independent`（adapter） | `bun run test` の 2 層（fake ポーラーの実プロセスと、共有スキルの実ポーラーとの結合。下記 adapter 節）。プロセスの終了・シグナル・タイミングに関わる変更は、負荷下（fork storm + フルスイート並列）での再実行と両 OS の CI で確かめる（#130 の spec に手順）。セッション遷移に関わる変更は omp 本体のイベント発火順（`agent-session.ts`）を読む |
| `independent`（それ以外） | `bun run typecheck` / `bun run typecheck:tests` / 対象スクリプトのワンショット実行 |
| `pr-watch`（凍結） | 実データ検証は行わない（凍結コードを動かさない） |

CI（`.github/workflows/ci.yml`、#89）が PR と `main` への push で macos-latest / ubuntu-24.04 の両方で `bun install --frozen-lockfile`（bun 1.4.0）→ `bun run typecheck` → `bun run typecheck:tests` → `bun run test` を回す。PR の green 判定は CI の checks で行う。`bun run test` の skip は `.github/scripts/check_skips.py` が期待値（下記 adapter 節）と厳密に照合し、想定外の skip は job の失敗になる。CI が走らない経路（workflow に触れないローカルだけの検証、CI 導入前の PR の記録）だけ **LOCAL-GREEN** と明記し、CI green とは書かない。手元の bun 1.3.14 は `bun.lock`（lockfileVersion 2）を読めないため、`bun install --frozen-lockfile` の確認は CI の実行結果で行う。

## 検証コマンド（spec の検証計画に書く形）

- 単体: `bun test agent/extensions/pr-watch-monitor/<file>.test.ts` / 全体: `bun run test`（= `bun test agent/checks agent/extensions`）
- 型: `bun run typecheck`（本体） / `bun run typecheck:tests`（テスト込み）
- 実機: 新しい omp セッションで `pr_watch_monitor` の start / status / stop を対象 PR に対して行う（隔離環境から本番 PR に副作用を出さない — 自分のテスト PR で。ポーラーは `@codex review` を投稿しうる）

## 対象リポジトリの線引き

**task-flow で扱うのは、この repo（`t3ta/dotomp`）に実体があるタスクだけ。** 判定は「直す実体のファイルがどのリポジトリにあるか」で決める。issue タイトルの `pr-watch:` のようなスコープ名は判定材料にならない — 同名のスキルとの取り違えに注意。

| 対象 | 実体 | 起票先 |
|---|---|---|
| pr-watch-monitor **adapter**（omp からポーラーを起動・配送する拡張） | `agent/extensions/pr-watch-monitor/`（この repo） | この repo |
| pr-watch **スキル**（監視の手順・分類・完了判定と、adapter が起動するランチャー `scripts/pr_watch_poll.sh` およびその実体 `pr_watch_poll.py` / `pr_status_check.py`） | `~/.agents/skills/pr-watch`（`t3ta/skills`） | `t3ta/skills` |
| create-pr / task-flow / magi-review 等、汎用スキル | `~/.agents/skills`（`t3ta/skills`） | `t3ta/skills` |
| 凍結された旧 pr-watch 拡張 | `agent/frozen/pr-watch/`（この repo） | 凍結中は起票しない（解除・削除・保存物の整理だけ `pr-watch` lane） |
| omp 本体（`@oh-my-pi/pi-coding-agent`）の不具合 | upstream | upstream の issue tracker（この repo には起票しない。回避策を拡張側で持つ場合のみここに起票） |
| `agent.db`・ランタイム DB・認証情報などホスト固有状態 | 各ホスト（追跡外） | 起票対象外 |

## 運用ホスト（対応プラットフォーム）

adapter は macOS と Linux（ubuntu-24.04）で CI が回り、両方で 3 ゲートが通る。Windows は未検証（bash と `ps` を前提にしたテストがあり、ポーラーのランチャーも bash）。旧拡張のサンドボックス要件と Windows の縮退モードは凍結され、`agent/frozen/pr-watch/PROJECT-FLOW-NOTES.md` にある。

ポーラーは起動時に GitHub トークン（`GH_TOKEN` → `GITHUB_TOKEN` → `gh auth token`）を要求するので、`gh auth` の済んでいないホストでは start の直後にポーラーが死に、失敗は通知として届く（下記 adapter 節）。

## リリース・デプロイ

- 反映先のホストは adapter が検証済みの macOS / Linux を選ぶ（下記「運用ホスト」）
- merge 後、拡張および共通 `agent/config.yml` は **各ホストの `~/.omp` で `git pull`** して反映する（omp は起動時に `agent/extensions/` と `agent/config.yml` を読む。動作中のセッションには反映されないので再起動が要る）。他ホストへの配布は skill-sync とは別（このリポジトリを clone しているホストごとに pull する）
  - **初回移行時の注意**: 以前追跡外だった `agent/config.yml` を独自編集している他ホストで初回 `git pull` すると、Git の既定動作（`--overwrite-ignore`）によりローカルの `agent/config.yml` が警告なく上書きされる。必要なら事前にリポジトリ外の一意な非公開ファイルへ退避してから pull する（例: `(umask 077 && dst=$(mktemp "$HOME/omp-config.yml.bak.XXXXXX") && cp ~/.omp/agent/config.yml "$dst")`）。`~/.omp` 内に退避コピーを置かず、固定名で既存バックアップを上書きしないこと。また、`agent/config.yaml` を使っているホストでは `agent/config.yml` が優先されてマージされないため、pull 前に内容を確認・統合する
  - **移行後の `git pull`**: `agent/config.yml` が追跡対象になるため、各ホストで未コミットの変更やローカルコミットを配布用ブランチ（`main`）に残すと上流更新との衝突や `pull.ff=only` で `git pull`（拡張更新を含む）が止まる。共有してよい共通設定の変更はトピックブランチで PR にする。認証情報や `dev.autoqaConsent` 等のホスト個別値が混ざった差分はステージ・コミット・`git stash` せず、必要なら上の方法でリポジトリ外へ退避したうえで `git restore --source=HEAD --staged --worktree -- agent/config.yml` でインデックスと作業ツリーの両方を `HEAD` に戻してから pull する（秘密値を一度ステージすると復元後も Git オブジェクトが残るため、最初からステージしないこと）


## pr-watch-monitor アダプター（現行）

**現行仕様（2026-09-09、#127）。** この節は稼働している `agent/extensions/pr-watch-monitor` についての記述である。

| 項目 | 内容 |
|---|---|
| lane | `independent`。`agent/extensions/pr-watch-monitor/**`。凍結された `pr-watch` lane とは別枠で、同時に進めてよい |
| 責務 | 共有スキルのポーラー（`~/.agents/skills/pr-watch/scripts/pr_watch_poll.sh`）を長寿命の子プロセスとして起動し、その stdout 1 行を 1 イベントとしてセッションへ配送するだけ。正規配置のみを使い、未配置・破損・利用不可時に `~/.claude/skills` へ fallback しない |
| 持たないもの | ポーリング・分類（A/B/C）・判断台帳・完了ゲート・マージ認可・GitHub 呼び出し。これらは実装しない |

**手順の正は共有スキル側**（`~/.agents/skills/pr-watch/SKILL.md`、`t3ta/skills`）。何を A とし何で止まるか、完了をどう判定するかはそちらが持つ。

**副作用（read-only ではない）**: watch を 1 本起こすと長寿命の子プロセスが立ち、その子がさらに `gh` とスキルの `pr_status_check.py` を起こす。さらにポーラー自身が、初回の HEAD 観測時と HEAD 変化のたびに、対象 PR へ `@codex review` をコメント投稿しうる（ポーラー側の fail-closed ゲート経由）。これはスキルの既存の監視契約であってアダプターが足したものではないが、「監視」という語から受ける印象と食い違うのでここに明記する。

**プロセスグループの終了境界**: `close` と SIGTERM grace deadline で保存PGIDの存在を再確認し、不在を観測したrunはSIGKILLを送らず終了する。存在するグループには従来のSIGTERM猶予後SIGKILLを維持する。確認とsignal送信は原子的ではなく、確認後の数値PGID再利用は保証範囲外であり、列挙・wrapperは追加しない。

**検証**: `bun test agent/extensions/pr-watch-monitor` と `bun run typecheck` / `bun run typecheck:tests`。テストは 2 層ある。

- 隔離した **fake ポーラー**（実プロセス）でアダプター自身の挙動 — 配送・stop・プロセスグループ停止・exit 報告・overflow・shutdown
- **実ポーラー**との結合（`integration.test.ts`）。隔離 HOME に共有スキルの `scripts/` を丸ごと複製し、`gh` スタブを PATH 先頭に置き（全 argv 記録、既知の read 形だけ応答、他は拒否）、`PR_WATCH_STATE_ROOT` も隔離する。`conditional_comment_poll.py` は gh を通らず `API_ROOT = "https://api.github.com"`（1 箇所・env 上書き無し）へ urllib で直接出るので、**複製側のその定数を localhost のテストサーバへ書き換え、複製に実ホスト名が 1 つも残っていないことを検査してから**実行する。ただしこれは複製ファイルへの文字列検査であって **OS レベルの通信遮断ではない** — 将来スクリプトに別の URL が増えれば検査で落ちるが、別の組み立て方をされた要求は捕まえられない。「実スクリプトの複製を endpoint 差し替えで試験している」という以上の保証はしない

**CI（#89）**: 上の 3 ゲートは macos-latest / ubuntu-24.04 の両方で PR ごとに走る。テスト step は空の `HOME` で走るので（runner の状態に依存させないため）`integration.test.ts` の 3 件は必ず skip になり、`.github/scripts/check_skips.py` はその 3 件だけを期待 skip として照合する（結合の検証は CI の保証範囲外。skills を配置した手元の `bun run test` で行う）。結合テストが増減したら期待値の照合が落ちるので、`check_skips.py` の `INTEGRATION_TESTS` を同じ PR で更新する。CI で 3 ゲートに落ちるテストが出ても、CI 側で timeout の延長や skip の追加で隠さず、`agent/extensions` 側の issue として起票する。

共有ホストで旧 pr-watch スイートを回さないこと（凍結コードのテストは実運用と同じ `stateRoot()` へ書き込む。#88）。

**実ポーラーの依存（結合テストで判明）**: ポーラーは**コンストラクタで GitHub トークンを要求する**（`conditional_comment_poll._auth_token`: `GH_TOKEN` → `GITHUB_TOKEN` → `gh auth token`）。解決できないと `RuntimeError` を送出して exit 1 で即終了する。したがって `gh auth` が済んでいないホストでは、`pr_watch_monitor` の `start` 自体は成功して**その直後にポーラーが死に、失敗は通知として届く**。「start が返った＝監視が始まった」と扱わないこと。

**未測**: 実 OMP セッションでの `sendMessage` の流量と、セッションが busy のときの `deliverAs` の実挙動は測定していない。テストで確認済みなのは「アダプター側で行が失われないこと」までで、OMP 本体の配送は #126 の凍結導入後に実測する。完了条件と混ぜないこと。
