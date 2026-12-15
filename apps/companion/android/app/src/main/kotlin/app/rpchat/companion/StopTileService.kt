package app.rpchat.companion

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.widget.Toast

/** A Quick Settings tile: one tap sends Stop, even from the lock screen. Unavailable while the policy takes Stop away. */
class StopTileService : TileService() {
    override fun onStartListening() {
        super.onStartListening()
        qsTile?.apply {
            state = if (StopQueue.allowed(this@StopTileService)) Tile.STATE_ACTIVE else Tile.STATE_UNAVAILABLE
            label = getString(R.string.stop)
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        if (!StopQueue.allowed(this)) return
        StopQueue.push(this, "tile")
        Toast.makeText(this, "Stop sent", Toast.LENGTH_SHORT).show()
    }
}
