# 领域规则与计算口径

本文件说明系统如何把设备消息转成治疗证据、连续性结论和服务履约结果。所有时间使用半开区间 `[start, end)`，事实按设备观察时间 `observedAt` 排序，接收入口时间 `receivedAt` 只用于判断可见性和上传延迟。

## 1. 在线 ≠ 治疗：证据门控

设备上报的 `usage_increment` 只是“用机片段”，必须同时通过下列门控才计入**有效治疗证据**：

| 门控 | 判定口径 | 排除原因代码 |
| --- | --- | --- |
| 患者绑定 | 片段时刻存在覆盖该患者-设备的绑定区间 | `not_bound` |
| 用机资格 | 资格台账无生效中的 `eligibility_suspended` | `suspended:<reason>` |
| 浓度自检 | 最近一次自检通过且未超过设备 `selfTestValidHours` | `self_test_missing` / `self_test_failed` / `self_test_expired` |
| 电源 | 无生效中的 `power_interrupted` | `power_outage` |
| 设置确认 | 存在已确认设置，设备上报值与确认值一致，且确认值落在氧疗计划范围内 | `setting_unconfirmed` / `setting_out_of_plan` |
| 耗材 | 耗材适用期覆盖片段时刻（仅对登记过耗材的设备） | `consumable_expired` |
| 维护周期 | 未超过 `maintenanceIntervalDays`，且未处于维修中 | `maintenance_overdue` / `in_maintenance` |
| 计量代次 | 片段声明的 `deviceEpoch` 等于该时刻设备所处代次 | `meter_epoch_mismatch` |
| 有效计划 | 片段时刻存在覆盖患者的氧疗计划片段 | `no_active_plan` |

门控按时间点逐段切片判定，同一片段的不同部分可以有不同结论；每段排除都保留具体原因、来源设备和原始事件。

### 离线与设置的特殊口径

- 设备离线期间，在**已确认设置和有效自检范围内**继续产生的用机片段，重连补传后仍计有效治疗；`receivedAt` 晚于 `observedAt` 登记为延迟上传，不改变发生时间。
- 未确认的设置变更（设备已上报但无确认，或上报值与确认值不一致）不能被后台当成生效，期间用机按 `setting_unconfirmed` 排除。
- 报警静音（`alarm_muted`）只是消音，未收到 `alarm_cleared` 前报警始终处于开放状态。

## 2. 计量代次

- 每台设备有初始 `epoch`；`meter_reset` 必须声明 `newEpoch`，复位后小时表从 0 起算，后续事件使用新代次序号。
- 同一代次内小时表读数倒退报 `meter_regression`；复位复用已存在代次报 `epoch_reused`；事件使用未知代次报 `epoch_mismatch`，对应用机片段按 `meter_epoch_mismatch` 排除。
- 代次序号只能在同一代次内比较，跨设备、跨代次不可直接比较。

## 3. 换机与连续性

换机生命周期：`replacement_started` → 新机 `replacement_delivered` → `replacement_self_tested` → `replacement_confirmed`。

- 过渡期从换机启动到新机完成设置确认；期间有效治疗证据或备用机启用区间覆盖的时间不算缺口，其余时间计入**连续性缺口**。
- 旧机在换机期间补传的片段照常参与门控评估；新机未完成三阶段前，随访人员看到待办阶段。
- 两台设备同时段的有效治疗先切片再取并集，重叠部分只计一次，并在 `overlapIntervals` 保留双方设备来源。

## 4. 资格与维修

- 资格变化只认显式台账事件 `eligibility_suspended` / `eligibility_restored`。
- `maintenance_completed` 是设备事件，**不会自动恢复患者用机资格**；修竣后资格仍暂停时报 `repaired_but_still_suspended`，下一步动作要求复检合格后显式恢复。
- 自检失败影响的计划范围 = 失败时刻到下一次通过时刻之间，与该设备绑定患者的计划片段的交集，随访看板同时给出可用备用机或替代安排。

## 5. 窗口结算

- 上报小时（`rawHours`）与有效小时（`qualifiedHours`）分别列示，结算只按有效小时。
- 跨机重叠已在有效小时中去重；存在 `prescribedHours` 时，计费小时取 `min(有效小时, 处方小时)`，超出部分保留为证据但不重复计费。
- `window_settled` 只改变结算状态，金额始终由证据重新计算，避免“在线时长即治疗时长”的失真结算。

## 6. 消息身份

- `envelopeId` 标识一次接收入口封装，不可重复。
- `messageId` 标识原始设备消息，重传到达时保留首达事实、登记 duplicate，不产生第二份事实；跨设备/跨代次复用同一 `messageId` 在结构校验阶段拒绝。
- `actorId`、`deviceId`、`contractId` 属于不同身份空间，`contractVersion` 只是消息声明，不代表接收方已经执行。
