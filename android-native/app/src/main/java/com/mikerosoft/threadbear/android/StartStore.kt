package com.mikerosoft.threadbear.android

import android.content.Context
import android.util.AtomicFile
import com.mikerosoft.threadbear.kit.NewThreadSettings
import com.mikerosoft.threadbear.kit.PhoneRunner
import com.mikerosoft.threadbear.kit.StartDelivery
import com.mikerosoft.threadbear.kit.StartingThread
import java.security.MessageDigest
import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject

/** Private to this pairing. No backup, token, attachments or transcript. */
internal class StartStore(context: Context) {
    private val file = AtomicFile(context.noBackupFilesDir.resolve("pending-starts.json"))
    private var owner = ""

    fun clear() {
        owner = ""
        file.delete()
    }

    fun load(url: String, token: String): Pair<List<PhoneRunner>, List<StartingThread>> {
        owner = MessageDigest.getInstance("SHA-256").digest("$url\n$token".toByteArray()).joinToString("") { "%02x".format(it) }
        val data = try { file.readFully() } catch (_: java.io.FileNotFoundException) { return emptyList<PhoneRunner>() to emptyList() }
        val root = JSONObject(String(data, Charsets.UTF_8))
        if (root.getString("owner") != owner) {
            file.delete()
            return emptyList<PhoneRunner>() to emptyList()
        }
        val targets = root.getJSONArray("targets").rows {
            PhoneRunner(getString("id"), getString("name"), lastSeenAt = Instant.EPOCH, main = optBoolean("main"))
        }
        return targets to root.getJSONArray("pending").rows {
            val delivery = when {
                has("command") -> StartDelivery.Accepted(getString("command"))
                has("failed") -> StartDelivery.Failed(getString("failed"))
                has("key") -> StartDelivery.Submitting(getString("key"))
                else -> StartDelivery.Local
            }
            StartingThread(getString("id"), getString("text"), optional("runner"),
                startedAt = Instant.ofEpochMilli(getLong("at")), failed = optional("failed"), delivery = delivery,
                settings = NewThreadSettings(optional("model"), optional("effort"), optional("pool"), optional("account"), optional("provider")))
        }
    }

    fun save(targets: List<PhoneRunner>, rows: List<StartingThread>) {
        check(owner.isNotEmpty())
        val names = JSONArray()
        targets.forEach { names.put(JSONObject().put("id", it.runnerId).put("name", it.name).put("main", it.main)) }
        val entries = JSONArray()
        for (row in rows) {
            if (row.photos != 0) continue
            val s = row.settings
            val value = JSONObject().put("id", row.id).put("text", row.message).put("at", row.startedAt.toEpochMilli())
                .put("runner", row.runnerId).put("model", s.model).put("effort", s.effort)
                .put("pool", s.poolId).put("account", s.accountId).put("provider", s.provider)
            when (val delivery = row.delivery) {
                is StartDelivery.Accepted -> value.put("command", delivery.commandId)
                is StartDelivery.Submitting -> value.put("key", delivery.key)
                is StartDelivery.Failed -> value.put("failed", delivery.note)
                StartDelivery.Local -> Unit
            }
            entries.put(value)
        }
        val bytes = JSONObject().put("owner", owner).put("targets", names).put("pending", entries).toString().toByteArray()
        val output = file.startWrite()
        try {
            output.write(bytes)
            file.finishWrite(output)
        } catch (e: Exception) {
            file.failWrite(output)
            throw e
        }
    }

    private fun JSONObject.optional(key: String): String? = if (has(key)) getString(key) else null
    private fun <T> JSONArray.rows(read: JSONObject.() -> T) = List(length()) { getJSONObject(it).read() }
}
