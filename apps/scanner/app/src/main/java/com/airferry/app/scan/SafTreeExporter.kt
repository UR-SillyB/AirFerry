package com.airferry.app.scan

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import java.io.File

/**
 * Export logical bundle paths into one Storage Access Framework tree.
 *
 * ContentStore keeps bundle member names as sanitized `/`-separated relative
 * paths. ACTION_CREATE_DOCUMENT cannot represent that hierarchy, so bundle
 * "save all" uses ACTION_OPEN_DOCUMENT_TREE and materializes each component
 * beneath the selected directory without ever allowing traversal.
 */
object SafTreeExporter {
    data class Item(val source: File, val relativePath: String)

    /**
     * Per-directory child index: parent key → (child display name →
     * (document URI, mime type)). Every `findChild` used to re-query the whole
     * parent directory for each unseen name, making a large bundle export
     * O(n²) cursor scans; the index lists each directory exactly once and is
     * updated as this run creates directories/leaf files. External
     * (out-of-run) mutations are ignored — same trust model as the parent-URI
     * cache below.
     *
     * Generic over the parent key and the child value so the scan-once policy
     * is exercisable by pure-JVM unit tests without SAF framework classes.
     */
    internal class ChildIndex<K, V> {
        private val cache = HashMap<K, MutableMap<String, V>>()

        /** Parents whose full child listing has already been pulled. */
        private val scannedParents = HashSet<K>()

        fun names(parent: K): MutableMap<String, V> =
            cache.getOrPut(parent) { mutableMapOf() }

        fun isScanned(parent: K): Boolean = parent in scannedParents

        fun markScanned(parent: K) {
            scannedParents.add(parent)
        }

        /**
         * Resolves [name] under [parent]. On the first miss for a parent that
         * has not been scanned yet, [list] runs exactly once, its entries are
         * merged into the cache and the parent is marked scanned. A null
         * [list] result (the provider refused the listing) leaves the parent
         * unscanned so the next lookup retries instead of caching a bogus
         * empty directory. Every later miss is a pure map hit — never a
         * re-query.
         */
        fun getOrScan(parent: K, name: String, list: () -> Map<String, V>?): V? {
            val cached = names(parent)
            cached[name]?.let { return it }
            if (isScanned(parent)) return null
            val listed = list() ?: return null
            cached.putAll(listed)
            markScanned(parent)
            return cached[name]
        }
    }

    fun copyAll(context: Context, treeUri: Uri, items: List<Item>): Int {
        if (items.isEmpty()) return 0
        val resolver = context.contentResolver
        val rootId = DocumentsContract.getTreeDocumentId(treeUri)
        val root = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootId)
        val directoryCache = hashMapOf("" to root)
        val childIndex = ChildIndex<String, Pair<Uri, String>>()
        var copied = 0

        for (item in items) {
            require(item.source.isFile) { "源文件不可用: ${item.relativePath}" }
            val safePath = FileNameUtil.sanitizeRelativePath(item.relativePath)
            val components = safePath.split('/').filter { it.isNotBlank() }
            require(components.isNotEmpty()) { "文件路径为空" }

            var parent = root
            var cacheKey = ""
            for (component in components.dropLast(1)) {
                cacheKey = if (cacheKey.isEmpty()) component else "$cacheKey/$component"
                parent = directoryCache[cacheKey] ?: findOrCreateDirectory(
                    context, treeUri, parent, component, childIndex
                ).also { directoryCache[cacheKey] = it }
            }

            val leaf = uniqueLeafName(context, treeUri, parent, components.last(), childIndex)
            val target = DocumentsContract.createDocument(
                resolver,
                parent,
                FileTransfer.mimeType(leaf),
                leaf,
            ) ?: throw java.io.IOException("无法创建文件: $safePath")
            // Keep the per-directory index in sync with what this run creates.
            childIndex.names(parent.toString())[leaf] = target to FileTransfer.mimeType(leaf)
            try {
                val out = resolver.openOutputStream(target, "w")
                    ?: throw java.io.IOException("无法写入文件: $safePath")
                out.use { output ->
                    item.source.inputStream().use { input -> input.copyTo(output, 1024 * 1024) }
                }
            } catch (e: Exception) {
                // Do not leave a zero/partial file behind when a provider or
                // source read fails midway through one member.
                try { DocumentsContract.deleteDocument(resolver, target) } catch (_: Exception) {}
                childIndex.names(parent.toString()).remove(leaf)
                throw e
            }
            copied++
        }
        return copied
    }

    private fun findOrCreateDirectory(
        context: Context,
        treeUri: Uri,
        parent: Uri,
        name: String,
        childIndex: ChildIndex<String, Pair<Uri, String>>,
    ): Uri {
        findChild(context, treeUri, parent, name, childIndex)?.let { (uri, mime) ->
            if (mime != DocumentsContract.Document.MIME_TYPE_DIR) {
                throw java.io.IOException("目标中已有同名文件，无法创建目录: $name")
            }
            return uri
        }
        val created = DocumentsContract.createDocument(
            context.contentResolver,
            parent,
            DocumentsContract.Document.MIME_TYPE_DIR,
            name,
        ) ?: throw java.io.IOException("无法创建目录: $name")
        childIndex.names(parent.toString())[name] = created to DocumentsContract.Document.MIME_TYPE_DIR
        // The fresh directory is known-empty: mark it scanned so the first
        // leaf lookup beneath it is a map hit instead of a listing query.
        childIndex.markScanned(created.toString())
        return created
    }

    private fun uniqueLeafName(
        context: Context,
        treeUri: Uri,
        parent: Uri,
        requested: String,
        childIndex: ChildIndex<String, Pair<Uri, String>>,
    ): String {
        if (findChild(context, treeUri, parent, requested, childIndex) == null) return requested
        val dot = requested.lastIndexOf('.')
        val base = if (dot > 0) requested.substring(0, dot) else requested
        val ext = if (dot > 0) requested.substring(dot) else ""
        var n = 1
        while (n < 10_000) {
            val candidate = "$base ($n)$ext"
            if (findChild(context, treeUri, parent, candidate, childIndex) == null) return candidate
            n++
        }
        throw java.io.IOException("目标目录同名文件过多: $requested")
    }

    private fun findChild(
        context: Context,
        treeUri: Uri,
        parent: Uri,
        name: String,
        childIndex: ChildIndex<String, Pair<Uri, String>>,
    ): Pair<Uri, String>? {
        val key = parent.toString()
        childIndex.names(key)[name]?.let { return it }
        // P2 regression guard: each parent directory is listed at most once
        // per export run. The old code re-queried the full directory for
        // every unseen name, so a 4096-member bundle exported into one folder
        // scanned ~8.39M cursor rows. After the first listing every miss is a
        // plain map hit, and children created during this run are inserted
        // into the cache directly (copyAll / findOrCreateDirectory).
        return childIndex.getOrScan(key, name) {
            val resolver = context.contentResolver
            val parentId = DocumentsContract.getDocumentId(parent)
            val children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId)
            val projection = arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
            )
            val cursor = resolver.query(children, projection, null, null, null)
                // A null cursor means the provider refused the listing: leave
                // the parent unscanned so the next lookup retries.
                ?: return@getOrScan null
            cursor.use {
                val idCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
                val nameCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                val mimeCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
                val listed = HashMap<String, Pair<Uri, String>>()
                while (cursor.moveToNext()) {
                    listed[cursor.getString(nameCol)] =
                        DocumentsContract.buildDocumentUriUsingTree(treeUri, cursor.getString(idCol)) to
                            cursor.getString(mimeCol)
                }
                listed
            }
        }
    }
}