package com.airferry.app.send

import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.ReadableByteChannel

/**
 * Actual bounded read loop shared by prepare's reusable hash slice and staging's
 * chunk buffer. The caller owns the channel and buffer; cancellation never frees
 * a native handle or closes a resource that another thread may still be using.
 * Check after read as well: a blocked provider may return only after cancellation.
 */
internal fun readChannelSlices(
    itemName: String,
    channel: ReadableByteChannel,
    buffer: ByteBuffer,
    remaining: Long,
    checkCancellation: () -> Unit,
    onSlice: (n: Int) -> Unit
) {
    var left = remaining
    while (left > 0) {
        checkCancellation()
        val start = buffer.position()
        buffer.limit(start + minOf(buffer.remaining().toLong(), left).toInt())
        val n = channel.read(buffer)
        checkCancellation()
        if (n < 0) throw IOException("源文件可能已变化或不可读（$itemName）：读取提前结束，请重新选择文件后发送")
        if (n == 0) throw IOException("源文件不可读（$itemName）：读取未返回数据")
        onSlice(n)
        left -= n
    }
}

/** Preserve verification and its diagnostic; only explain this specific failure. */
internal fun formatSendFailure(message: String): String =
    if (message.contains("staged chunk ") && message.contains("hash mismatch")) {
        "源文件在准备后可能已变化或读取不稳定，分块哈希校验失败。请确保文件不再修改，重新选择后发送。\n$message"
    } else {
        message
    }
