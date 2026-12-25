# WindOps 模型训练

## 同码异义 Agentic RL 实验

```bash
npm run training:agentic-rl
npm run training:agentic-rl -- --seed 43 --out generated-knowledge/windops-training/agentic-rl-v2-seed43
npm run serve:doc-knowledge
```

实验依据 `wind-llmwiki/fault-index.jsonl` 构造同码异义场景。按完整报码的哈希分配训练、验证和测试，同一报码的所有场景只进入一个集合。各策略共享只读故障码目录，测试期允许查询留出报码的目录证据。场景的故障名称和设备范围来自目录，用户的回答可用性和告警中的范围线索由六种固定配置模拟。结果衡量目录支持下的多步决策。

服务启动后，从 Windrise 首页打开「诊断回放实验」，或进入 `/agentic-rl`。选择案例、策略和追问预算，跟随 Agent 的问题提供对应字段，也可以选择暂时无法确认。页面展示接下来的工具动作、诊断依据和回放结果。默认权重生成后，网页即可使用学习策略。

每轮最多五步。一种场景开局已知厂家，其他场景从无范围信息的故障码开始。动作包括询问机型、厂家或风场，查询手册或告警快照，给出有目录依据的故障名称，或弃答转人工。工具查询复用只读执行器，模拟告警只提供设备范围。诊断成功要求故障名称和厂家匹配，目标有机型时还须匹配机型，否则匹配风场。线性 Q-learning 根据每步观测更新动作价值，输入为证据置信度、预计信息增益、工具状态和剩余预算等特征。动作策略的权重由验证集奖励选定。

用同一批留出场景对比学习策略、采用默认 AEG 门控的规则策略，以及在验证集上校准熵阈值、最低诊断置信度和告警使用开关的规则策略。三组策略共用动作成本和诊断判分。报告按每轮最多 0、1、2 次追问列出正确率、错诊率、弃答率、平均追问和工具调用次数，以及平均成本和奖励。交互成本为实验设定的相对权重。占全部场景的错诊率和仅在已诊断场景中的错诊率均有记录。

默认将 `report.json` 和 `policy.json` 写入 `generated-knowledge/windops-training/agentic-rl-v2/`。报告包含数据摘要、留出指标和一条示例轨迹。策略文件保存所选轮次的 Q 权重。

### 对齐实际交互成本

报告的 `effortMatchedAeg` 同时提供按平均追问次数和按总交互成本对齐的估计。在相同单次追问上限内，运行固定的 AEG 配置及不同追问强度的规则策略。根据这些策略的实际平均交互量，线性混合夹住 RL 工作点的两个规则结果。混合权重只用交互量确定。工作点不在已测区间内时，报告可比较的区间。插值代表随机分配两种固定规则的期望表现。

对齐结果中的 `bootstrap` 记录 RL 减去 AEG 的错诊率和弃答率差异的 95% 区间。按完整报码成组、有放回地做 2,000 次配对抽样，保留同码场景的相关性，并固定该测试集上的 AEG 混合权重。区间描述该训练运行及其对照下的评估不确定性。不同种子的测试报码可能重叠，分别报告各次运行。

复用已有策略更新报告可加 `--policy <policy.json>`。如使用其他种子生成的策略，运行时同时指定对应的 `--seed`。

### 固定留出集与自适应规则基线

```bash
npm run benchmark:agentic-rl
```

默认按报码将一次划分固定为种子 47，并使用四组训练随机种子。比较验证集校准的 AEG、单位成本预期熵减规则和单位成本一步预期诊断价值规则。两种自适应规则可选择具体追问、告警查询、手册查询、诊断或转人工。它们从训练场景估计追问和告警可返回的范围字段，再利用共享手册目录计算询问能带来的信息或诊断价值。规则配置和 RL 检查点都在验证集选定。

输出到 `generated-knowledge/windops-training/fixed-holdout-benchmark/`。报告同时列出同追问上限的实测结果、对齐平均追问次数和总成本的估计，以及按完整报码配对抽样的区间。对照只在验证集选出的规则配置之间插值，测试集的成本或追问次数用于匹配工作点。比较区间超出规则覆盖范围时标记为无法对齐。

### 导入历史案例作外部评估

```bash
npm run eval:agentic-rl:archive -- --archive generated-knowledge/windops-training/site-archive.jsonl
```

输入为 JSONL，每行一个已结案工单。以下只用于说明字段。

```jsonl
{"caseId":"example-001","workOrderRef":"WO-EXAMPLE","code":"100123","openedAt":"2025-01-10T10:00:00+08:00","resolvedAt":"2025-01-10T11:30:00+08:00","initialScope":{"brand":"华仪"},"clarifications":[{"field":"model","value":"HW2S2000(103)型风力发电机","observedAt":"2025-01-10T10:05:00+08:00"}],"alarmSnapshot":{"sourceRef":"ALARM-EXAMPLE","observedAt":"2025-01-10T09:52:00+08:00","availableAt":"2025-01-10T09:53:00+08:00","scope":{}},"diagnosis":{"name":"电网C相电压低","scope":{"brand":"华仪","model":"HW2S2000(103)型风力发电机"}}}
```

`initialScope`、`clarifications`、`alarmSnapshot` 可省略。初始范围应来自工单开放时已知的信息，澄清要有结案前的记录，快照须在工单开放前可用。只接受策略原训练划分中留出的同码异义报码。最终诊断只用于评分，未记录的反事实答复返回未知。默认输出汇总指标和排除计数到 `archive-report.json`，供评估现有策略。时间顺序和引用字段通过格式校验，原始记录与结论的真实性由提供数据的一方确认。

要在同一份历史记录上运行自适应规则和 RL 的完整对照，可用预先选定的时间截点。

```bash
npm run benchmark:agentic-rl -- --archive generated-knowledge/windops-training/site-archive.jsonl --archive-after 2025-01-01T00:00:00Z --out generated-knowledge/windops-training/archive-benchmark
```

先使用目录模拟数据训练或校准策略，再把冻结的策略用于外部案例。外部记录不参与参数选择。报告中的 `externalArchive` 和 `archiveResults` 保存外部评估及纳入计数。传入命令中的日期是格式示例，正式评估应在读到结果前选定截点。

## SFT 与 DPO

```text
风电对话与证据 → 质量门禁 → 专家复核 → SFT / DPO 数据集
基础指令模型 → LoRA SFT → 以冻结的 SFT 模型为参考做 LoRA DPO → 合并权重
```

## 项目资料 SFT 种子集

`generated-knowledge/windops-training/sft-seed-v1/` 包含 `sft-train.jsonl`、`sft-validation.jsonl` 和 `manifest.json`。样本基于故障码索引、案例报告与题库，覆盖九个厂家以及故障码查询、适用性判断、现场诊断、安全边界和工单草稿。故障码样本来自版本化资料和问答模板，现场样本由资料改编。每条样本的 `sources` 记录来源路径与行号。

故障码样本按完整报码分组，现场样本按场景分组。独立保留现有故障码回归脚本里的 200、320、504、303804，供该脚本继续检查。数据通过格式、引用与切分检查，领域专家复核状态为待复核。

用以下命令重建种子集。输出使用新目录，样本采用 `prompt` 和 `completion` 格式，可直接传给 SFT 训练入口。

```bash
node windops/training/build-seed-sft.mjs generated-knowledge/windops-training/sft-seed-rebuild
python windops/training/train.py sft \
  --base-model Qwen/Qwen2.5-0.5B-Instruct \
  --dataset generated-knowledge/windops-training/sft-seed-rebuild \
  --output generated-knowledge/windops-training/sft-seed-adapter
```

## 收集与复核

将下面的环境变量用于文档知识服务。仅在允许使用对话做训练的环境开启采集。

```bash
export WINDOPS_CAPTURE_TRAINING=1
export WINDOPS_REVIEW_POOL_PATH=generated-knowledge/windops-training/review-pool.jsonl
npm run serve:doc-knowledge
```

审核池中的新候选包含本轮问题、最近四轮对话、检索证据摘要、完整答复和质量门禁结果。候选会应用现有的脱敏规则，复核时仍需检查场站信息和业务数据。旧记录只保存答复预览，需重新采集完整样本。采集的对话和证据按训练格式组织，与线上推理使用的完整提示词有所不同。

文档知识服务记录检索证据。需要 SCADA、告警快照等工具观测才能通过门禁的案例，可从已有真实观测的离线记录导入。输入 JSONL 每行包含 `query`、`answer`，以及可选的 `context` 与 `toolObservations`。前者使用 WindOps Case 的上下文字段，例如 `models` 或 `windFarmId`，后者使用工具执行器返回的 `observation` 对象。若答复依赖工具结果，在相应观测的 `evidence` 中填写实际结果的文本摘要。导入后使用同一套复核流程。

```bash
npm run training:windops -- ingest --input generated-knowledge/windops-training/offline-turns.jsonl
```

导出可复核的候选。在审核结果文件中每行填写一条决定，将示例中的 `reviewId` 换成候选的实际 ID。联系信息等定向脱敏会再次应用于专家填写的 `chosen`。

```bash
node windops/training/dataset.mjs candidates > generated-knowledge/windops-training/candidates.jsonl
```

```jsonl
{"reviewId":"<样本ID>","reviewer":"expert-01","use":"sft"}
{"reviewId":"<另一个样本ID>","reviewer":"expert-01","use":"dpo","chosen":"<专家核实后给出的完整优选答复>"}
{"reviewId":"<第三个样本ID>","reviewer":"expert-01","use":"skip"}
```

- `sft` 使用质量门禁通过且经专家认可的原答复，训练损失只覆盖最后一条助理回复。
- `dpo` 在同一提示下比较专家填写的优选答复和原答复。复核者需确认优选答复由提示中的证据支持，并检查机型和作业安全边界。
- `skip` 表示排除该样本。未复核的候选也会排除。已有轨迹奖励保留作复盘参考，DPO 使用专家偏好对。

## 构建数据集

```bash
TRAIN_ROOT=generated-knowledge/windops-training
npm run training:windops -- build \
  --reviews "$TRAIN_ROOT/reviews.jsonl" --out "$TRAIN_ROOT/dataset-v1" --validation 0.1
```

这会生成 SFT 和 DPO 各自的训练、验证 JSONL 及一份 `manifest.json`。有 Case ID 的样本按 Case ID 固定分配，缺失 Case ID 的样本按问题文本分配。小批数据可能没有验证样本，此时训练只保存训练指标。训练集为空时对应阶段会报错。

## 训练与导出

需要 Python 3.11 或 3.12，以及能加载所选权重的 CPU、Apple MPS 或 CUDA。以下以 Qwen2.5-0.5B-Instruct 为例，可替换为支持文本对话模板的 Hugging Face 模型或本地模型目录。

```bash
python3.11 -m venv "$TRAIN_ROOT/venv"
source "$TRAIN_ROOT/venv/bin/activate"
python -m pip install -r windops/training/requirements.txt

python windops/training/train.py sft \
  --base-model Qwen/Qwen2.5-0.5B-Instruct \
  --dataset "$TRAIN_ROOT/dataset-v1" --output "$TRAIN_ROOT/sft-v1"

python windops/training/train.py dpo \
  --sft-adapter "$TRAIN_ROOT/sft-v1" \
  --dataset "$TRAIN_ROOT/dataset-v1" --output "$TRAIN_ROOT/dpo-v1"

python windops/training/train.py export \
  --sft-adapter "$TRAIN_ROOT/sft-v1" --dpo-adapter "$TRAIN_ROOT/dpo-v1" \
  --output "$TRAIN_ROOT/model-v1"
```

训练长度默认上限 2048 个 token。若样本超限，脚本会报告样本 ID，可清理该样本的冗长上下文或调整 `--max-length`。加 `--cpu` 可强制使用 CPU，`--max-steps 1` 可验证训练是否跑通。输出目录每次使用新版本名。

SFT 和 DPO 各自保存 LoRA 权重和 `windrise-run.json`。有验证集时，记录训练前后的验证损失，DPO 还记录偏好准确率和奖励差。最终导出包含完整权重和 tokenizer。将模型交给支持 Hugging Face 权重的 OpenAI 兼容服务，例如 CUDA 环境的 vLLM，再用文档知识服务的 `OPENAI_COMPAT_BASE_URL`、`OPENAI_COMPAT_MODEL` 和 `OPENAI_COMPAT_API_KEY` 指定地址、模型名和服务所需的令牌。使用 LM Studio 时，需要先将合并权重转换为其支持的格式，例如 GGUF。
