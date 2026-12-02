# 设备消息契约

## 范围

本资料面向家用制氧设备与氧疗资料，用于本地开发和复现消息边界。设备在线、制氧自检和有效治疗时长不能互相替代。

## 身份与版本

- `actorId`、`deviceId` 和 `contractId` 属于不同身份空间。
- `deviceEpoch` 描述消息产生时设备所处的代际；更换、重新绑定或计量复位后不可沿用旧代际序号。
- `contractVersion` 是消息声明的契约版本，不表示接收方已经接受或执行该版本。

## 时间和重复消息

- `observedAt` 表示设备或现场声明的观察时间，`receivedAt` 表示入口接收时间。
- `envelopeId` 标识一次接收封装，`messageId` 标识原始设备消息。同一 `messageId` 可以重复到达，不应据此生成第二份设备事实。
- `sequence` 仅作为当前合成设备代际内的线索；跨设备或跨代际不能直接比较。

## 样例对象

资料包含角色 `patient`, `device_technician`, `care_coordinator`，设备 `oxygen_concentrator`, `backup_concentrator`, `usage_meter`，以及消息类型 `setting_reported`, `self_test`, `usage_increment`, `alarm_reported`, `replacement_delivered`。这些名称描述输入，不规定项目必须采用的内部结构或处理顺序。
