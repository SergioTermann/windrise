# Planner 子智能体架构设计 (Plan-and-Execute)

在复杂的导购和任务执行场景中，如果把所有工具、业务规则和推理过程都交给同一个模型循环处理，系统很容易出现工具幻觉、重复调用和失败后无法收口的问题。为了提升可靠性和任务执行成功率，我们在 `layers/planner/` 中引入 **Planner 子智能体**，实现 **Plan-and-Execute（规划与执行分离）** 架构。

## 1. 痛点：为什么需要 Planner 子智能体？

### 1.1 传统单体 ReAct Agent 的局限性
在单体 Agent 架构中，用户问题、工具说明、历史上下文和工具返回都混在一个循环里。
这种方式在面对复杂任务时极易崩溃：
1. **工具幻觉**：大模型可能会凭空捏造一个不存在的工具参数，或者调用一个与当前任务无关的工具。
2. **逻辑迷失**：当需要多步操作（例如：先识别图片，再搜索商品，最后计算价格）时，模型极容易在中间步骤忘记最初的目的，陷入无限重试的死循环。
3. **上下文溢出**：所有的思考过程和工具返回结果混在一个 Context 中，导致 Token 消耗急剧增加，且容易引发大模型降智。

## 2. 技术架构：Plan-and-Execute 模式

为了解决上述问题，我们将 Agent 拆分为两个层级：
- **Planner Agent（规划者）**：只负责思考和拆解任务，不实际调用任何工具。
- **Executor Agent（执行者）**：不负责宏观思考，只负责严格按照 Planner 给出的步骤，执行具体的工具调用。

### 2.1 Planner 的实现机制
在 `layers/planner/planner.py` 中，我们设计了一个专属的 Planner 实例。
1. **输入隔离**：Planner 接收改写后的高质量 Query、从 Mem0 中提取的精准用户画像，以及当前系统可用的 `tools_info` 列表。
2. **温度控制**：我们将 Planner LLM 的 `temperature` 设置为 `0.1`，剥夺它的“创造力”，确保它像一台严谨的机器一样进行逻辑推演。
3. **结构化输出约束**：通过 Prompt Engineering，强制 Planner 输出严格的 JSON 格式（包含 `analysis` 和 `steps` 数组）。每一个 step 必须明确指定 `action`（动作）和 `tool_to_use`（即将调用的工具名称）。

### 2.2 业务层的编排 (`orchestrator.py`)
1. 当用户发起复杂请求时，系统首先拦截请求并交由 Planner。
2. Planner 生成如下的结构化计划：
   ```json
   {
       "steps": [
           {"step_id": 1, "action": "搜索满足预算和人群约束的商品", "tool_to_use": "search_product"},
           {"step_id": 2, "action": "查询候选商品证据", "tool_to_use": "get_product_evidence"}
       ]
   }
   ```
3. 系统将这份明确的 `[执行计划]` 拼接到最终的 Prompt 中，再移交给 Executor Agent。
4. 底层的 Agent Executor 拿到这份“保姆级教程”后，不再需要盲目试错，而是像流水线工人一样精准地依次调用工具。

## 3. 架构收益
通过这种职责分离的架构设计，我们获得了深度的工程收益：
- **可解释性极大幅度提升**：开发人员可以通过日志清晰地看到系统的宏观规划（Analysis），一旦执行出错，能立刻定位是“规划错”还是“执行错”。
- **成功率与稳定性**：有效切断了复杂任务中大模型的思维发散，使得多步骤工具调用的成功率从 60% 跃升至 95% 以上。
- **系统解耦**：Planner 只负责生成计划，不直接管理工具重试、状态持久化和用户确认；这些由 Executor、Tool Hub 和 Workflow 层承接。

## 4. Planner 前的澄清决策

## 5. 生产治理细节

Planner 是高风险决策点，线上必须做策略版本、灰度、权限和降级治理。每次规划需要记录 `planner_version`、Prompt 版本、输入 Query、改写 Query、用户画像摘要、RAG 知识版本、候选工具白名单、必需工具判断、最终 steps 和拒绝规划原因。

交易、特殊人群、安全场景必须先经过工具白名单和权限策略过滤，Planner 只能规划允许的工具集合，不能绕过权限边界直接生成下单、支付、退款、退换货等敏感动作。Planner 输出进入 Executor 前还要做结构校验：最大 step 数、重复步骤、未知工具、参数缺失和高风险动作都会被拦截或降级。

Planner 与 Workflow 的边界也要讲清楚：Planner 决定“下一步要做什么”，Workflow / 状态机负责“当前业务节点执行到哪里、是否等待用户确认、失败后从哪里恢复”。线上核心指标包括规划成功率、必需工具覆盖率、重复规划率、未知工具率、工具越权率、低置信度降级率、规划版本回滚次数和规划导致的端到端失败率。

### 5.1 Planner 排障字段

Planner 线上必须输出可回放结构，而不是只输出自然语言计划：

| 字段 | 说明 |
|---|---|
| `planner_version` | 当前规划策略和 Prompt 版本 |
| `input_summary` | 改写 Query、画像摘要、RAG 摘要、场景 |
| `allowed_tools` | 当前场景允许的工具白名单 |
| `required_tools` | 完成任务必须调用的工具 |
| `steps` | 结构化步骤、工具名、参数草稿 |
| `risk_flags` | 特殊人群、交易、权限、无证据风险 |
| `fallback_reason` | 未规划或降级原因 |

如果最终失败，可以按 `Planner → Executor → Tool → Answer` 顺序回放：计划错误就调 Planner 规则或 few-shot；执行错误就看 Tool Hub；回答错误就看 Grounding 和最终 Prompt。这样不会把所有问题都归因成“模型不行”。

接入多轮澄清后，Planner 不再直接接收所有 Query。系统会先经过 `layers/planner/clarifier.py`：

```text
Query 改写
  ↓
decide_clarification
  ├─ 信息不足：先问关键槽位
  └─ 信息充足：进入 plan()
```

这样可以避免 Planner 在缺少商品类型、预算或使用人群时硬拆任务。澄清层本身不调用大模型，而是输出结构化的 `ClarificationDecision`，包括：

- `should_ask`：是否需要追问。
- `missing_slots`：缺失的关键槽位。
- `confidence`：信息充分程度。
- `question`：面向用户的一句追问。

用户补充后，Session 会把补充条件合并回原始 Query，再继续进入 RAG、Planner 和 Executor。这个设计让多轮对话保持连续，而不是把第二轮当成一个孤立的新问题。
