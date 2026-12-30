package cn.shuyin.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackRecoveryTest {
    @org.junit.Test
    fun preparationRequiresNewProgressAfterResume() {
        val progress = PrepareProgress()
        org.junit.Assert.assertFalse(progress.changed(0, 0))
        org.junit.Assert.assertTrue(progress.changed(42000, 42000))
        org.junit.Assert.assertFalse(progress.changed(42000, 42000))
        org.junit.Assert.assertTrue(progress.changed(45000, 42000))
        org.junit.Assert.assertTrue(progress.changed(8000, 8000))
        org.junit.Assert.assertFalse(progress.changed(8000, 8000))
        progress.reset()
        org.junit.Assert.assertTrue(progress.changed(8000, 8000))
        org.junit.Assert.assertFalse(progress.changed(8000, 8000))
    }

    private val headset = HeadsetKey(8, "A")

    @Test fun earlyEndCoversFirstSecondsButNotTail() {
        assertTrue(earlyEnd(2.0, 200.0))
        assertTrue(earlyEnd(60.0, 200.0))
        assertFalse(earlyEnd(190.0, 200.0))
        assertFalse(earlyEnd(2.0, 0.0))
    }

    @Test fun reconnectRequiresBothEventsSameDeviceAndSameTrack() {
        for (removedFirst in listOf(false, true)) {
            val r = HeadsetReconnect()
            if (removedFirst) r.removed(listOf(headset), 2, 7, 900)
            r.pause(2, 7, 1000)
            if (!removedFirst) r.removed(listOf(headset), 2, 7, 1100)
            assertFalse(r.take(listOf(HeadsetKey(8, "B")), 2, 7))
            assertFalse(r.take(listOf(headset), 3, 7))
            assertFalse(r.take(listOf(headset), 2, 8))
            assertTrue(r.take(listOf(headset), 2, 7))
            assertFalse(r.take(listOf(headset), 2, 7))
        }
    }

    @Test fun manualPauseOrUnrelatedRemovalCannotResume() {
        val r = HeadsetReconnect()
        r.removed(listOf(headset), 1, 0, 0)
        r.pause(1, 0, 3000)
        assertFalse(r.take(listOf(headset), 1, 0))
        r.removed(listOf(headset), 1, 0, 3010)
        r.cancel()
        assertFalse(r.take(listOf(headset), 1, 0))
    }

    @Test fun networkRetryWaitsForFocusAndRejectsSupersededPlayers() {
        val player = Any()
        val wait = NetworkWait(player, 2, 4)
        var starts = 0
        fun attempt(current: Any, seq: Int, index: Int, want: Boolean, focus: Boolean) =
            wait.tryResume(current, seq, index, want, { focus }, { starts++; true })
        assertFalse(attempt(player, 2, 4, true, false))
        assertFalse(attempt(player, 2, 4, false, true))
        assertFalse(attempt(Any(), 2, 4, true, true))
        assertFalse(attempt(player, 3, 4, true, true))
        assertFalse(attempt(player, 2, 5, true, true))
        assertEquals(0, starts)
        assertFalse(wait.tryResume(player, 2, 4, true, { true }, { false }))
        assertTrue(attempt(player, 2, 4, true, true))
        assertEquals(1, starts)
    }
}
