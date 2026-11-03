package com.airferry.app.scan

/** ROOT geometry is enough for pre-Manifest resume, never for publication. */
internal object ReceiverSnapshotPolicy {
    fun requirePublishable(snapshot: ReceiverSessionManager.Snapshot) {
        require(snapshot.metaConfirmed && snapshot.entries.isNotEmpty() &&
            snapshot.entries.size == snapshot.entryCount &&
            snapshot.entries.any { it.kind != 3 }) {
            "恢复快照缺少完整 Manifest 文件表；断点已保留"
        }
    }
}
